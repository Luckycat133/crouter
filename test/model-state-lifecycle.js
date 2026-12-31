'use strict';
// Actual dispatcher, private fixture state, offline provider and fake Claude.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const root=process.argv[2]||path.resolve(__dirname,'..'),shell=process.env.TEST_SHELL||'sh';
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-model-state-lifecycle-'));
const text=(file,value,mode=0o600)=>fs.writeFileSync(file,value,{mode});
const read=file=>fs.readFileSync(file,'utf8'),exists=file=>fs.existsSync(file);
const provider=`PROVIDER_NAME=demo\nBASE_URL=https://unused.invalid\nMODEL=standard\nMODEL_ALIASES='other standard'\nCONTEXT_TOKENS=65536\nMAX_OUTPUT_TOKENS=8192\nAUTH_MODE=none\nMODELS_DISCOVERY=static\nPRE_START='printf "%s" "\${CROUTER_SESSION_PAID_FALLBACK:-unset}" > "$CAPTURE"; printf "%s" "$_main_model" > "$MODEL_CAPTURE"'\n`;
const preload=`const fs=require('node:fs'),cp=require('node:child_process'); const rename=fs.renameSync;
fs.renameSync=function(a,b){if(process.env.FAULT_FILE===String(b)&&!fs.existsSync(process.env.FAULT_MARKER)){
 fs.writeFileSync(process.env.FAULT_MARKER,'');
 if(process.env.FAULT_MODE==='read-during'||process.env.FAULT_MODE==='use-during'){
  rename.apply(this,arguments);
  const args=JSON.parse(process.env.FAULT_ARGS),env={...process.env};delete env.FAULT_FILE;delete env.NODE_OPTIONS;
  const result=cp.spawnSync(process.env.TEST_SHELL,[process.env.FIXTURE_CLI,...args],{env,encoding:'utf8',timeout:8000});
  fs.writeFileSync(process.env.FAULT_RESULT,JSON.stringify({status:result.status,stdout:result.stdout,stderr:result.stderr}));return;
 }
 if(process.env.FAULT_MODE==='crash'){rename.apply(this,arguments);process.kill(process.pid,'SIGKILL');}
 if(process.env.FAULT_MODE==='after')rename.apply(this,arguments);
 throw Object.assign(new Error('fixture rename failure'),{code:'EIO'});
 }return rename.apply(this,arguments);};`;
function setup(name){
 const base=path.join(temporary,name),repo=path.join(base,'repo'),home=path.join(base,'home'),state=path.join(home,'state','crouter'),tmp=path.join(base,'tmp');
 for(const d of [repo,home,state,tmp])fs.mkdirSync(d,{recursive:true,mode:0o700});
 for(const dir of ['bin','lib'])fs.cpSync(path.join(root,dir),path.join(repo,dir),{recursive:true});fs.mkdirSync(path.join(repo,'providers'));
 text(path.join(repo,'VERSION'),'fixture\n');text(path.join(repo,'providers','demo.sh'),provider);text(path.join(repo,'providers','second.sh'),provider.replace('PROVIDER_NAME=demo','PROVIDER_NAME=second'));
 fs.cpSync(path.join(root,'providers','openrouter.sh'),path.join(repo,'providers','openrouter.sh'));
 const bin=path.join(base,'bin');fs.mkdirSync(bin);text(path.join(bin,'claude'),'#!/bin/sh\nprintf "%s" "$ANTHROPIC_MODEL" > "$MODEL_CAPTURE"\nexit 0\n',0o700);
 text(path.join(bin,'security'),'#!/bin/sh\nexit 44\n',0o700);text(path.join(bin,'curl'),'#!/bin/sh\nexit 98\n',0o700);
 const entry=path.join(repo,'bin','crouter'),hook=path.join(base,'fault.cjs');text(hook,preload);
 const env={PATH:bin+path.delimiter+path.dirname(process.execPath)+path.delimiter+'/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,USER:'fixture',NODE_BIN:process.execPath,CLAUDE_BIN:path.join(bin,'claude'),XDG_STATE_HOME:path.dirname(state),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),TMPDIR:tmp,CROUTER_PROVIDER_ASSETS:'0',CROUTER_ALLOW_UNSAFE_HOOKS:'1',CAPTURE:path.join(base,'paid'),MODEL_CAPTURE:path.join(base,'model'),TEST_SHELL:shell,FIXTURE_CLI:entry,FAULT_MARKER:path.join(base,'fault-marker'),FAULT_RESULT:path.join(base,'fault-result'),NODE_OPTIONS:'--require='+hook};
 const run=(args,input='',extra={})=>{const r=cp.spawnSync(shell,[entry,...args],{cwd:base,env:{...env,...extra},input,encoding:'utf8',timeout:20000});if(r.error)throw r.error;return r;};
 const stateCli=(args,extra={})=>{const r=cp.spawnSync(process.execPath,[path.join(repo,'lib','model-state.js'),...args],{env:{...env,...extra},encoding:'utf8',timeout:20000});if(r.error)throw r.error;return r;};
 const f={base,repo,home,state,env,entry,run,stateCli,record:path.join(state,'selection-demo.json'),model:path.join(state,'last-model-demo'),context:path.join(state,'demo-context'),target:path.join(state,'selection'),lock:path.join(state,'.model-state.lock')};
 f.seed=()=>ok(stateCli(['write-default','demo','standard','4096','512']));f.plan=(args=[])=>{const r=run(['demo',...args,'--plan']);ok(r);return JSON.parse(r.stdout);};
 f.fault=(file,mode,args=[])=>({FAULT_FILE:file,FAULT_MODE:mode,FAULT_ARGS:JSON.stringify(args)});return f;
}
const ok=r=>assert.equal(r.status,0,(r.stderr||r.stdout).trim());const bad=r=>assert.notEqual(r.status,0,'unexpected success');
let passed=0,failed=0;
async function check(name,fn){if(process.env.CASE&&process.env.CASE!==name)return;try{await fn(setup(name));console.log('ok persistent state - '+name);passed++;}catch(e){console.log('not ok persistent state - '+name+': '+e.message);failed++;}}
(async()=>{
 await check('unknown-record-version',f=>{f.seed();const x=JSON.parse(read(f.record));x.schema_version=2;text(f.record,JSON.stringify(x));bad(f.run(['demo','--plan']));});
 await check('wrong-record-provider',f=>{f.seed();const x=JSON.parse(read(f.record));x.provider='second';text(f.record,JSON.stringify(x));bad(f.run(['demo','--plan']));});
 await check('missing-record-model',f=>{f.seed();const x=JSON.parse(read(f.record));delete x.model;text(f.record,JSON.stringify(x));bad(f.run(['demo','--plan']));});
 await check('missing-saved-cap',f=>{f.seed();const x=JSON.parse(read(f.record));delete x.context_length;text(f.record,JSON.stringify(x));bad(f.run(['demo','--plan']));});
 await check('missing-saved-output-cap',f=>{f.seed();const x=JSON.parse(read(f.record));delete x.max_output_tokens;text(f.record,JSON.stringify(x));bad(f.run(['demo','--plan']));});
 await check('truncated-legacy-limit',f=>{text(f.model,'standard\n');text(f.context,'');bad(f.run(['demo','--plan']));});
 await check('linked-record-read',f=>{f.seed();const other=path.join(f.base,'outside');fs.renameSync(f.record,other);fs.symlinkSync(other,f.record);bad(f.run(['demo','--plan']));});
 await check('hardlinked-record-read',f=>{f.seed();fs.linkSync(f.record,path.join(f.base,'outside'));bad(f.run(['demo','--plan']));});
 await check('invalid-legacy-limit',f=>{text(f.model,'standard\n');text(f.context,'4096junk');bad(f.run(['demo','--plan']));});
 await check('legacy-model-multiline',f=>{text(f.model,'standard\nother\n');bad(f.run(['demo','--plan']));});
 await check('legacy-model-directory',f=>{fs.mkdirSync(f.model);bad(f.run(['demo','--plan']));});
 await check('relative-state-save',f=>{bad(f.run(['demo','--apply-only'],'',{XDG_STATE_HOME:'relative-state'}));assert.equal(exists(path.join(f.base,'relative-state')),false);});
 await check('linked-state-directory',f=>{const other=path.join(f.base,'outside');fs.renameSync(f.state,other);fs.symlinkSync(other,f.state);bad(f.run(['demo','--apply-only']));assert.deepEqual(fs.readdirSync(other),[]);});
 await check('authoritative-model-not-stale-mirror',f=>{f.seed();text(f.model,'other\n');const p=f.plan();assert.equal(p.model,'standard');assert.equal(p.contextTokens,4096);assert.equal(p.maxOutputTokens,512);});
 await check('no-partial-model-published',f=>{f.seed();ok(f.run(['demo','--model','other','--set-default'],'',f.fault(f.model,'read-during',['demo','--plan'])));const r=JSON.parse(read(f.env.FAULT_RESULT));if(r.status===0){const p=JSON.parse(r.stdout);assert.equal(p.model,'standard');assert.equal(p.contextTokens,4096);}else assert.match(r.stderr,/state|selection|saved model/i);});
 await check('first-write-no-partial-model',f=>{ok(f.run(['demo','--model','other','--set-default'],'',f.fault(f.model,'read-during',['demo','--plan'])));const r=JSON.parse(read(f.env.FAULT_RESULT));if(r.status===0)assert.equal(JSON.parse(r.stdout).model,'standard');else assert.match(r.stderr,/state|selection|saved model/i);});
 await check('default-post-rename-rollback',f=>{f.seed();ok(f.run(['use','second']));const old=[f.record,f.model,f.context,f.target].map(read);bad(f.run(['demo','--model','other','--set-default'],'',f.fault(f.target,'after')));assert.deepEqual([f.record,f.model,f.context,f.target].map(read),old);});
 await check('rollback-only-touched',f=>{f.seed();const inode=fs.statSync(f.record).ino;const old=read(f.record);bad(f.run(['demo','--model','standard','--set-default'],'',f.fault(f.context,'before')));assert.equal(read(f.record),old);assert.equal(fs.statSync(f.record).ino,inode);});
 await check('concurrent-use-does-not-claim-lost-save',f=>{f.seed();ok(f.run(['demo','--model','other','--set-default'],'',f.fault(f.record,'use-during',['use','second'])));const r=JSON.parse(read(f.env.FAULT_RESULT));if(r.status===0)assert.equal(read(f.target),'second\n');else assert.match(r.stderr,/state|selection|busy|locked/i);});
 await check('interrupted-lock-blocks-reads-writes',f=>{f.seed();fs.mkdirSync(f.lock);text(path.join(f.lock,'owner.json'),JSON.stringify({schema:1,pid:2147483647,token:'dead',kind:'node'}));bad(f.run(['demo','--plan']));bad(f.run(['demo','--apply-only']));bad(f.run(['use','second']));assert.equal(read(f.target),'demo\n');assert.ok(exists(f.lock));});
 await check('legacy-selection-lock-blocks-plan',f=>{f.seed();fs.mkdirSync(path.join(f.state,'.selection-demo.lock'));bad(f.run(['demo','--plan']));});
 await check('legacy-openrouter-writer-shares-record',f=>{ok(f.stateCli(['write','openrouter','old-model','4096','512']));text(path.join(f.state,'openrouter-models-cache.json'),JSON.stringify([{id:'fixture/new',context_length:32000}]));const r=cp.spawnSync(process.execPath,[path.join(f.repo,'bin','openrouter-models'),'--set','fixture/new'],{env:f.env,encoding:'utf8',timeout:8000});ok(r);const record=JSON.parse(read(path.join(f.state,'selection-openrouter.json')));assert.equal(record.model,'fixture/new');assert.equal(record.context_length,null);});
 await check('migration-record-and-limits',f=>{f.seed();const archive=path.join(f.base,'transfer.crm');ok(f.run(['migrate','export',archive,'--password-stdin'],'fixture-password-123\n'));const other=setup('migration-destination');ok(other.stateCli(['write-default','demo','other','9999','999']));ok(other.run(['migrate','import',archive,'--yes','--portable','--password-stdin'],'fixture-password-123\n'));const p=other.plan();assert.equal(p.model,'standard');assert.equal(p.contextTokens,4096);assert.equal(p.maxOutputTokens,512);ok(other.run(['migrate','verify',archive,'--portable','--password-stdin'],'fixture-password-123\n'));const record=JSON.parse(read(other.record));record.context_length=65000;text(other.record,JSON.stringify(record));bad(other.run(['migrate','verify',archive,'--portable','--password-stdin'],'fixture-password-123\n'));});
 await check('migration-legacy-model-context',f=>{text(f.model,'standard\n');text(f.context,'4096');const archive=path.join(f.base,'legacy.crm');ok(f.run(['migrate','export',archive,'--password-stdin'],'fixture-password-123\n'));const other=setup('legacy-destination');ok(other.stateCli(['write-default','demo','standard','6000','600']));ok(other.run(['migrate','import',archive,'--yes','--portable','--password-stdin'],'fixture-password-123\n'));const p=other.plan();assert.equal(p.model,'standard');assert.equal(p.contextTokens,4096);assert.equal(p.maxOutputTokens,4096);});
 await check('crashed-writer-recovery',f=>{f.seed();ok(f.run(['use','second']));const old=[f.record,f.model,f.context,f.target].map(read);bad(f.run(['demo','--model','other','--set-default'],'',f.fault(f.model,'crash')));assert.ok(exists(f.lock));bad(f.run(['demo','--plan']));ok(f.run(['state','recover']));assert.deepEqual([f.record,f.model,f.context,f.target].map(read),old);assert.equal(exists(f.lock),false);assert.equal(exists(path.join(f.state,'.selection-demo.lock')),false);assert.equal(f.plan().model,'standard');});
 await check('recovery-refuses-external-edit',f=>{f.seed();bad(f.run(['demo','--model','other','--set-default'],'',f.fault(f.model,'crash')));text(f.record,'external-change');const old=read(f.model);bad(f.run(['state','recover']));assert.equal(read(f.record),'external-change');assert.equal(read(f.model),old);assert.ok(exists(f.lock));});
 await check('recovery-never-revives-paid-approval',f=>{const prefs=path.join(f.state,'ui.json');text(prefs,JSON.stringify({schema_version:1,paidFallback:true}));const result=cp.spawnSync(process.execPath,['-e',"require(process.argv[1]).saveUiPreferences(process.argv[2],false)",path.join(f.repo,'lib','model-state.js'),f.state],{env:{...f.env,...f.fault(prefs,'crash')},encoding:'utf8'});bad(result);assert.ok(exists(f.lock));ok(f.run(['state','recover']));assert.equal(JSON.parse(read(prefs)).paidFallback,false);});
 await check('recovery-refuses-live-owner',f=>{f.seed();fs.mkdirSync(f.lock);text(path.join(f.lock,'owner.json'),JSON.stringify({schema:1,pid:process.pid,token:'live-fixture',kind:'node'}));bad(f.run(['state','recover']));assert.ok(exists(f.lock));});
 await check('migration-v1-no-record-clears-old-cap',f=>{f.seed();const archive=path.join(f.base,'v1.crm'),{seal}=require(path.join(root,'lib','migration-archive.js'));const payload={format:1,source:{root:f.repo,home:f.home,state:path.join(f.repo,'.state'),userState:f.state},files:[{area:'user',name:'selection',data:Buffer.from('demo\n').toString('base64')},{area:'user',name:'last-model-demo',data:Buffer.from('standard\n').toString('base64')}],keys:[],env:[],notes:[]};text(archive,seal(payload,'fixture-password-123'));ok(f.run(['migrate','import',archive,'--yes','--portable','--password-stdin'],'fixture-password-123\n'));const p=f.plan();assert.equal(p.contextTokens,65536);assert.equal(p.maxOutputTokens,8192);assert.equal(exists(f.context),false);ok(f.run(['migrate','verify',archive,'--portable','--password-stdin'],'fixture-password-123\n'));});
 await check('migration-does-not-overwrite-locked-state',f=>{f.seed();const archive=path.join(f.base,'transfer.crm');ok(f.run(['migrate','export',archive,'--password-stdin'],'fixture-password-123\n'));const target=setup('locked-migration-destination');ok(target.stateCli(['write-default','demo','other','9999','999']));fs.mkdirSync(target.lock);const old=[target.record,target.model,target.context,target.target].map(read);bad(target.run(['migrate','import',archive,'--yes','--portable','--password-stdin'],'fixture-password-123\n'));assert.deepEqual([target.record,target.model,target.context,target.target].map(read),old);});
 if(cp.spawnSync('python3',['--version'],{stdio:'ignore'}).status===0){
  const tty=(f,action)=>ok(cp.spawnSync('python3',[path.join(__dirname,'state-home-tty.py'),f.entry,shell,f.state,action],{env:f.env,encoding:'utf8',timeout:30000}));
  await check('home-reloads-paid-authorization',f=>{f.seed();text(path.join(f.state,'ui.json'),JSON.stringify({schema_version:1,paidFallback:true}));tty(f,'stale-paid');assert.equal(read(f.env.CAPTURE),'0');});
  await check('home-linked-preference-fails-closed',f=>{f.seed();const other=path.join(f.base,'outside-ui');text(other,JSON.stringify({schema_version:1,paidFallback:true}));fs.symlinkSync(other,path.join(f.state,'ui.json'));tty(f,'linked-paid');assert.equal(read(f.env.CAPTURE),'0');});
  await check('home-linked-target-not-launched',f=>{f.seed();const other=path.join(f.base,'outside-selection');fs.renameSync(f.target,other);fs.symlinkSync(other,f.target);tty(f,'linked-target');assert.equal(exists(f.env.CAPTURE),false);});
  await check('browse-newer-explicit-save-wins',f=>{f.seed();tty(f,'browse');assert.equal(JSON.parse(read(f.record)).model,'standard');assert.equal(read(f.env.MODEL_CAPTURE),'other');});
 }else console.log('SKIP state PTY: python3 unavailable');
 console.log(`${passed} passed, ${failed} failed`);if(failed)process.exitCode=1;
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>fs.rmSync(temporary,{recursive:true,force:true}));
