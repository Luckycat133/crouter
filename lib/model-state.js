'use strict';
const path = require('node:path');
const {catalogOptions, positive, readCatalogCache, safeId} = require('./catalog.js');
const {PROVIDER,TARGET,modelRecord,recordLimits,limit}=require('./state-schema.js');
const {stateDirectory,statePaths,selectionSnapshot,limitsOf,readTarget,readStateJson,withStateLock,commitState,recoverState}=require('./state-store.js');
const {snapshot}=require('./credential-registry.js');
const asJson=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
function current(paths) { return selectionSnapshot(paths).model; }
function recent(paths) {
  try {
    const value=readStateJson(paths.dir,path.basename(paths.recent),16384);
    if(value?.schema_version===1&&safeId(value.model)&&Number.isSafeInteger(value.completedAt)&&value.completedAt>=0)return value;
  }catch(_){}
  return null;
}
const MAX_FAVORITES=256;
function validFavorite(id){
  if(typeof id!=='string')return false;
  const slash=id.indexOf('/');return slash>0&&PROVIDER.test(id.slice(0,slash))&&safeId(id.slice(slash+1));
}
function parseFavorites(value){
  if(value===null)return new Set();
  if(value.schema_version!==1||!Array.isArray(value.models)||value.models.length>MAX_FAVORITES||!value.models.every(validFavorite))throw new Error('invalid favorites state');
  return new Set(value.models);
}
function readFavorites(dir){try{return parseFavorites(readStateJson(dir,'favorites.json'));}catch(_){throw new Error('无法读取收藏，请检查收藏文件。');}}
function toggleFavorite(dir,id){
  if(!validFavorite(id))throw new Error('无效的收藏模型。');
  try{return withStateLock(dir,guard=>{
    const bytes=snapshot(path.join(dir,'favorites.json'),256*1024).bytes;
    const favorites=parseFavorites(bytes===null?null:JSON.parse(bytes));
    if(!favorites.delete(id)){if(favorites.size>=MAX_FAVORITES)throw new Error('已达到收藏上限。');favorites.add(id);}
    commitState(guard,[['favorites.json',asJson({schema_version:1,models:[...favorites]})]]);return favorites;
  },{legacy:'.favorites.lock'});}catch(error){if(/state is locked/.test(error.message))throw new Error('收藏正在更新，请稍后重试。');throw error;}
}
function readUiPreferences(dir){
  try{const value=readStateJson(dir,'ui.json',16384);if(value?.schema_version===1&&typeof value.paidFallback==='boolean')return {schema_version:1,paidFallback:value.paidFallback};}catch(_){}
  return {schema_version:1,paidFallback:false};
}
function saveUiPreferences(dir,paidFallback){
  if(typeof paidFallback!=='boolean')throw new Error('invalid billing preference');
  return withStateLock(dir,guard=>commitState(guard,[['ui.json',asJson({schema_version:1,paidFallback})]]));
}
function saveSelection(paths,provider,model,{makeDefault=false,expectedRevision}={}){
  if(paths.provider!==provider)throw new Error('invalid model state provider');
  const record=modelRecord(provider,model.id,model.context_length,model.max_output_tokens);
  return withStateLock(paths.dir,guard=>{
    // Delayed automatic saves may never undo a newer explicit selection.
    if(expectedRevision&&selectionSnapshot(paths,{locked:true}).revision!==expectedRevision)return false;
    const updates=[[path.basename(paths.model),Buffer.from(record.model+'\n')],
      [path.basename(paths.context),record.context_length===null?null:Buffer.from(String(record.context_length))],
      [path.basename(paths.record),asJson(record)]];
    if(makeDefault)updates.push(['selection',Buffer.from(provider+'\n')]);
    commitState(guard,updates);return true;
  },{legacy:`.selection-${provider}.lock`});
}
function readModelLimits(provider,model){try{return limitsOf(selectionSnapshot(statePaths(provider)),model);}catch(_){return {};}}
function readContext(provider,model){return readModelLimits(provider,model).context||null;}
function saveTarget(dir,target){
  if(!TARGET.test(target))throw new Error('invalid selected target');
  return withStateLock(dir,guard=>commitState(guard,[['selection',Buffer.from(target+'\n')]]));
}
function clearTarget(dir){return withStateLock(dir,guard=>commitState(guard,[['selection',null]]));}
function saveRecent(paths,model){return withStateLock(paths.dir,guard=>commitState(guard,[[path.basename(paths.recent),asJson({schema_version:1,model,completedAt:Date.now()})]]));}

function describePlan(provider, model, context, output, compact) {
  const e = process.env;
  const refs = (value) => [...new Set(value.trim().split(/\s+/).filter((x) => /^[A-Za-z0-9._:@+-]+$/.test(x)))];
  const origin = (url) => {
    try { const u = new URL(url); return ['https:', 'http:'].includes(u.protocol) ? u.origin : null; } catch (_) { return null; }
  };
  const scope = (surface, url, names) => ({surface, origin: origin(url), credentialRefs: refs(names)});
  const tiers = e.LP_NATIVE ? null : {opus: e.LP_TIER_OPUS, sonnet: e.LP_TIER_SONNET, haiku: e.LP_TIER_HAIKU, subagent: e.LP_TIER_SUBAGENT};
  const candidates = [];
  if (e.LP_DEFAULT_URL) candidates.push(scope('default', e.LP_DEFAULT_URL, e.LP_DEFAULT_REFS));
  if (e.LP_PLAN_URL) candidates.push(scope('plan', e.LP_PLAN_URL, e.LP_PLAN_REFS));
  if (e.LP_API_URL) candidates.push(scope('api', e.LP_API_URL, e.LP_API_REFS));
  if (!candidates.length) candidates.push(scope('direct', e.LP_SOURCE, e.LP_AUTH_REFS));
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(e.LP_EFFORT) ? e.LP_EFFORT : null;
  const warnings = [];
  if (!positive(context)) warnings.push('Model context is unknown');
  if (!effort && (e.LP_EFFORT || e.LP_EFFORT_SOURCE === 'caller')) warnings.push('Effort is delegated to Claude Code');
  const assets = e.LP_ASSETS_ENABLED === '0' ? null : {
    profile: e.LP_ASSET_PROFILE || (e.LP_AUTH_MODE === 'surfaces' ? 'empty' : null),
    plugins: e.LP_PLUGINS.split('\n').filter(Boolean).map((dir) => path.basename(dir)),
    planPlugins: e.LP_PLAN_PLUGINS.split('\n').filter(Boolean).map((dir) => path.basename(dir)),
    apiPlugins: e.LP_API_PLUGINS.split('\n').filter(Boolean).map((dir) => path.basename(dir)),
  };
  const client = {name: 'claude-code', nativeBackend: e.LP_NATIVE || null, strictMcp: Boolean(assets && assets.profile && e.LP_STRICT_MCP === '1')};
  if (positive(e.LP_CLIENT_OUTPUT_TOKENS)) {
    // This is the setting sent to Claude Code, which can apply its own cap.
    // Keep it out of maxOutputTokens: an unknown model limit remains unknown.
    client.outputBudgetTokens = positive(output) || positive(e.LP_CLIENT_OUTPUT_TOKENS);
    client.outputBudgetSource = positive(output) ? 'model-limit' : 'provider-client-fallback';
  }
  return {
    schemaVersion: 1, model, source: {provider, authMode: e.LP_AUTH_MODE, origin: origin(e.LP_SOURCE), candidates},
    tiers, contextTokens: positive(context), maxOutputTokens: positive(output), compactAtTokens: positive(compact),
    effort, effortSource: e.LP_EFFORT_SOURCE,
    constraints: {paidFallback: e.LP_PAID_FALLBACK === '1', crossModelFallback: e.LP_CROSS_MODEL_FALLBACK === '1'},
    services: e.LP_SERVICE ? [e.LP_SERVICE] : [], assets,
    client,
    warnings,
  };
}
module.exports={statePaths,current,recent,readFavorites,toggleFavorite,saveSelection,readContext,readModelLimits,readUiPreferences,saveUiPreferences,readTarget};
if(require.main===module){
  try{
    const [action,provider,model,context,output,compact]=process.argv.slice(2);
    if(action==='recover'){recoverState(stateDirectory());console.log('model state recovered');}
    else if(action==='target-write'){saveTarget(stateDirectory(),provider);}
    else if(action==='target-clear'){clearTarget(stateDirectory());}
    else if(action==='target-read'){process.stdout.write(readTarget(stateDirectory()));}
    else{
      if(!PROVIDER.test(provider||''))throw new Error('invalid model selection');
      const paths=statePaths(provider);
      if(action==='remembered'||action==='revision'){
        const saved=selectionSnapshot(paths);
        process.stdout.write(action==='revision'?saved.revision:`${saved.revision}\t${saved.model}`);
      }else{
        if(!safeId(model))throw new Error('invalid model selection');
        if(['write','write-default','write-if-current','write-checked','write-default-checked'].includes(action)){
          const conditional=action==='write-if-current'||action.endsWith('-checked');
          if(conditional&&!/^[a-f0-9]{64}$/.test(compact||''))throw new Error('invalid selection revision');
          // Empty CLI fields explicitly mean unknown; nonempty malformed
          // values must never silently erase a previously known ceiling.
          const token=value=>value===''||value===undefined?null:limit(Number(value));
          const applied=saveSelection(paths,provider,{id:model,context_length:token(context),max_output_tokens:token(output)},
            {makeDefault:action==='write-default'||action==='write-default-checked',expectedRevision:conditional?compact:undefined});
          // A delayed automatic save historically skips quietly, but an
          // explicit requested save must not claim success when it lost CAS.
          if(!applied&&action.endsWith('-checked'))throw new Error('saved model changed during selection; retry');
        }else if(action==='context')process.stdout.write(String(readContext(provider,model)||''));
        else if(action==='limits'){
          const saved=selectionSnapshot(paths);
          if(context&&saved.revision!==context)throw new Error('saved model changed before planning; retry');
          const limits=limitsOf(saved,model);
          const cache=readCatalogCache({...catalogOptions(),provider,cacheFile:paths.cache});
          const row=cache?.models.find(entry=>entry.id===model);
          const bounds=[limits.context,limits.output,row?.context_length,row?.max_output_tokens].map(value=>value||0);
          process.stdout.write(`${bounds.join(' ')} ${saved.revision}`);
        }else if(action==='plan')console.log(JSON.stringify(describePlan(provider,model,context,output,compact),null,2));
        else if(action==='recent')saveRecent(paths,model);
        else throw new Error('unsupported model-state operation');
      }
    }
  }catch(e){console.error('model-state: '+e.message);process.exitCode=1;}
}
