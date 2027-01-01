#!/usr/bin/env node
'use strict';
// Interactive front end to existing application operations, not shell command
// strings. No key or login token is ever read by this process.
const path = require('node:path');
const {picker,menuLine,clean}=require('./model-picker.js');
const {runOperation,OperationError}=require('./interactive-child.js');
const {parseInventory}=require('./home-inventory.js');
const {statePaths, recent, readFavorites, toggleFavorite, readUiPreferences, saveUiPreferences, readTarget} = require('./model-state.js');
const {stateDirectory,selectionSnapshot}=require('./state-store.js');
const root=process.argv[2],cli=path.join(root,'bin','crouter'),state=stateDirectory();
const closing=new AbortController();
async function run(args,capture=false,expectedProfileRevision=null,expectedSelectionRevision=null){
  // Every child observes the CURRENT stored billing authorization. Do not
  // inherit stale selection/profile expectations from unrelated invocations.
  const prefs=readUiPreferences(state);
  const env={...process.env,CROUTER_SESSION_PAID_FALLBACK:prefs.paidFallback?'1':'0',CROUTER_SESSION_CROSS_MODEL_FALLBACK:'0'};
  delete env.CROUTER_EXPECTED_LOCAL_PROFILE_REVISION;
  delete env.CROUTER_EXPECTED_SELECTION_REVISION;
  if(expectedProfileRevision)env.CROUTER_EXPECTED_LOCAL_PROFILE_REVISION=expectedProfileRevision;
  if(expectedSelectionRevision)env.CROUTER_EXPECTED_SELECTION_REVISION=expectedSelectionRevision;
  const result=await runOperation(cli,args,{env,capture,signal:closing.signal});
  if(capture){
    if(result.code!==0)throw new OperationError('child','inventory operation failed');
    return result.stdout;
  }
  if(result.code!==0)console.error('操作未完成（退出码 '+result.code+(result.signal?', '+result.signal:'')+'）。');
  return result.code;
}
const ask=prompt=>menuLine(prompt,{signal:closing.signal});
async function choose(rows, title) {
  console.log(`\n${title}`);
  rows.forEach((x, i) => console.log(`  ${i + 1}. ${clean(x.label)}`));
  const value = await ask('输入编号；回车返回：');
  if (!value) return null;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > rows.length) { console.log('编号无效。'); return null; }
  return rows[Number(value) - 1].value;
}
async function inventory() {
  return parseInventory(await run(['_inventory'],true));
}
function selection(){
  try{return readTarget(state);}catch(error){console.error('无法读取默认来源；请检查选择状态。');return '';}
}
function remembered(provider){try{return selectionSnapshot(statePaths(provider));}catch(_){console.error('无法读取已保存模型；请检查模型状态。');return null;}}
function providerState(provider) {
  const labels = {'no-key': '待配置凭证', ready: '已配置凭证', local: '无需配置 Key', native: '原生认证', unknown: '账号模型状态未知', unavailable: '账号模型不可用', 'credential-unavailable': '凭证暂不可访问'};
  const surfaces = [provider.hasPlan && '订阅', provider.hasApi && '按量 API'].filter(Boolean).join('/');
  const state = labels[provider.status] || '配置状态未知';
  return surfaces ? `${state} · 支持${surfaces}` : state;
}
function selectProvider(providers, title, {includeAll = false, selected = ''} = {}) {
  const rows = providers.map((p) => ({
    id: p.name, name: p.description, label: [p.name, p.description, providerState(p)].filter(Boolean).join(' · '), provider: p,
  }));
  if (includeAll) rows.unshift({id: '', name: '全部来源', label: '全部来源'});
  return picker(rows, title, selected, '搜名称或说明', {plain:true,signal:closing.signal});
}
async function selectModel(providers) {
  const ready = providers.filter((p) => !['no-key','credential-unavailable'].includes(p.status) && p.models.length);
  const recents=new Map(), revisions=new Map();
  for (const p of ready) {
    const last=recent(statePaths(p.name));
    revisions.set(p.name,remembered(p.name)?.revision||null);
    if (last) recents.set(`${p.name}/${last.model}`, last.completedAt);
  }
  const models = ready.flatMap((p) => p.models.map((m) => ({
    ...m, id: `${p.name}/${m.id}`, provider: p.name, localProfileRevision:p.localProfileRevision, name: `${m.name} ${p.description}`, detail: providerState(p),
  })));
  if (!models.length) { console.log('尚无可用来源；请先添加 Key，或配置本地模型。'); return; }
  let favorites = new Set();
  try { favorites = readFavorites(state); }
  catch (error) { console.error(error.message); }
  const favorite = {
    has: (row) => favorites.has(row.id),
    toggle: (row) => { favorites = toggleFavorite(state, row.id); return favorites.has(row.id); },
  };
  const order = (a, b) => Number(favorite.has(b)) - Number(favorite.has(a)) || (recents.get(b.id) || 0) - (recents.get(a.id) || 0);
  const target = selection();
  const rememberedModel=target&&ready.some(p=>p.name===target)?remembered(target)?.model:'';
  let scope = '', query = '', selectedId = '', freeOnly = false;
  if (!models.some((m) => favorite.has(m) || recents.has(m.id)) && rememberedModel) selectedId = `${target}/${rememberedModel}`;
  for (;;) {
    const visible = scope ? models.filter((m) => m.provider === scope) : models;
    const m = await picker(visible, 'crouter', selectedId, `来源：${scope || '全部'} · 目录权益待验证`,
      {allowSave: true, chooseSource: ready.length > 1, favorite, order, initialQuery:query,initialFreeOnly:freeOnly,signal:closing.signal});
    if (!m) return;
    if (m.chooseSource) {
      const choice = await selectProvider(ready, '筛选模型来源', {includeAll: true, selected: scope});
      if (choice) {
        scope = choice.id;
        query = selectedId = '';
      } else {
        query = m.query;
        selectedId = m.selectedId;
      }
      freeOnly = m.freeOnly;
      continue;
    }
    const model = m.id.slice(m.provider.length + 1);
    const revision=m.saveDefault?revisions.get(m.provider):null;
    if(m.saveDefault&&!revision){console.error('已保存模型状态不可读；请修复后重试。');return;}
    await run([m.provider,'--model',model,m.saveDefault?'--set-default':'--once'],false,m.localProfileRevision,revision);
    return;
  }
}
async function addKey(p) {
  let surface = p.hasPlan ? 'plan' : p.hasApi ? 'api' : '';
  if (p.hasPlan && p.hasApi) surface = await choose([{label: '订阅／套餐 Key', value: 'plan'}, {label: '按量付费 API Key', value: 'api'}], '请选择 Key 的实际用途，不自动猜测');
  if (surface === null) return;
  const args = ['add', p.name];
  if (surface) args.push('--surface', surface);
  await run(args);
}
async function configureBuiltInSource(providers) {
  const p = (await selectProvider(providers, '配置内置来源'))?.provider;
  if (!p) return;
  if (p.status === 'local' || p.status === 'native') {
    console.log(`${p.name} · ${providerState(p)}。从“选择模型”进入。`);
    return;
  }
  await addKey(p);
}
async function keys(providers) {
  const p = (await selectProvider(providers, '账号与 Key'))?.provider;
  if (!p) return;
  const action = await choose([{label: '添加或替换 Key', value: 'add'}, {label: '查看已登记 Key（不显示密钥）', value: 'list'}, {label: '删除登记的 Key', value: 'remove'}], p.name);
  if (action === 'list') { await run(['list', 'keys', p.name]); return; }
  if (action === 'add') { await addKey(p); return; }
  if (action === 'remove') {
    const key = await choose(p.keys.map((k) => ({label: `${k.surface} · ${k.ref}`, value: k})), '选择要删除的登记项');
    if (!key) return;
    const args = ['remove', p.name, '--name', key.ref];
    if (p.hasPlan || p.hasApi) args.push('--surface', key.surface);
    await run(args);
  }
}
async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('交互首页需要终端；脚本请直接指定 provider，例如 crouter minimax');
  while(!closing.signal.aborted){
    let providers;
    try{providers=await inventory();}
    catch(error){
      if(closing.signal.aborted||error.kind==='cancelled')return;
      console.error('无法读取来源列表；请检查配置。回车重试，q 退出。');
      const answer=await ask('重试：');
      if(answer===null||answer==='q')return;
      continue;
    }
    const prefs=readUiPreferences(state);
    const selected = selection();
    const p = providers.find((x) => x.name === selected);
    const persisted=p?remembered(p.name):null;
    const displayed=p&&persisted?(persisted.model||p.model):'';
    console.log(`\ncrouter · Claude Code\n当前：${clean(selected || '未选择')} ${p ? clean(persisted===null?'（状态不可读）':displayed) : ''}\n订阅耗尽后按量兜底：${prefs.paidFallback ? '已明确允许（仍不跨模型）' : '关闭'}\n`);
    console.log('  Enter 继续使用当前模型\n  1 选择模型\n  2 账号、订阅与 Key\n  3 配置内置来源\n  4 刷新某个来源的模型目录\n  5 检查与修复\n  6 按量兜底设置\n  7 使用 Claude 原生登录\n  q 退出');
    const action = await ask('请选择：');
    if(action===null||action==='q'||closing.signal.aborted)return;
    try{
      if (action === '') {
        if (!p || persisted===null) { console.log('请先选择模型或修复保存状态。遗留 app 选择不会被自动改写。'); continue; }
        // The model and provider actually shown by the idle menu are the
        // authorized Continue target, not a later invisible default.
        const refreshed=remembered(p.name);
        if(selection()!==selected||!refreshed||refreshed.revision!==persisted.revision){
          console.log('默认来源或模型已改变；请确认更新后的选择。');continue;
        }
        await run([p.name,'--model',displayed,'--once'],false,p.localProfileRevision,persisted.revision);
      } else if (action === '1') await selectModel(providers);
      else if (action === '2') await keys(providers);
      else if (action === '3') await configureBuiltInSource(providers);
      else if (action === '4') {
        const source = (await selectProvider(providers, '刷新目录'))?.provider;
        if (source) await run(['models', source.name, '--refresh']);
      } else if (action === '5') {
        const source = (await selectProvider(providers, '选择要检查的来源'))?.provider;
        if (source) await run(['doctor', source.name]);
      } else if (action === '6') {
        const answer = await choose([{label: '关闭订阅的 API 兜底（仅配置 API 的来源仍按量计费）', value: false}, {label: '允许同模型退回已配置 API Key（可能产生费用）', value: true}], '此设置用于从本首页启动的新会话');
        if (answer !== null) { try { saveUiPreferences(state,answer); } catch(error) { console.error('无法保存按量兜底设置，请检查状态后重试。'); } }
      } else if (action === '7') await run(['claude']);
      else console.log('请选择菜单项。');
    }catch(error){
      if(closing.signal.aborted)return;
      console.error('操作未完成，请返回重试。');
    }
  }
}
const shutdownHandlers=new Map();
for(const [sig,code] of [['SIGTERM',143],['SIGHUP',129]]){
  const fn=()=>{process.exitCode=code;closing.abort();};
  shutdownHandlers.set(sig,fn);process.on(sig,fn);
}
main().catch((e) => { console.error(`crouter: ${clean(e.message)}`); process.exitCode = 1; }).finally(()=>{
  for(const [sig,fn] of shutdownHandlers)process.removeListener(sig,fn);
});
