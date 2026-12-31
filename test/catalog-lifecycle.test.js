'use strict';
// Isolated catalog transport, publication and production-consumer regressions.
// Every directory/inference URL is loopback, every credential a synthetic fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {once, getEventListeners} = require('node:events');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {requestJson, fetchCatalog, loadCatalog, readCatalogCache, normalizeModels, catalogOptions, scopeKey, isFree} = require('../lib/catalog.js');
const {loadAccountLiveCatalog} = require('../lib/account-live-catalog.js');
const ROOT = path.resolve(__dirname, '..');
const exec = promisify(execFile);
const ids = rows => rows.map(row => row.id);
const json = (res, value) => res.end(JSON.stringify(value));
const rows = (...ids) => ({data: ids.map(id => ({id}))});
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-catalog-life-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
async function fixtureServer(t, handler) {
  const srv = http.createServer(handler);
  srv.listen(0, '127.0.0.1'); await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return `http://127.0.0.1:${srv.address().port}`;
}
function fixtureCli(t, providers) {
  const dir = temp(t);
  for (const folder of ['bin', 'lib']) fs.cpSync(path.join(ROOT, folder), path.join(dir, folder), {recursive:true});
  for (const folder of ['providers', 'home', 'state', 'stubs']) fs.mkdirSync(path.join(dir, folder));
  fs.writeFileSync(path.join(dir,'VERSION'),'fixture\n');
  for (const [provider, code] of Object.entries(providers)) {
    fs.writeFileSync(path.join(dir, 'providers', provider + '.sh'), `PROVIDER_NAME=${provider}\n${code}\n`);
  }
  const securityLog = path.join(dir,'security.log');
  const security = path.join(dir,'stubs','security');
  fs.writeFileSync(security, `#!/bin/sh\ncase " $* " in *" -w "*) printf 'decrypt\\n' >> "$FIXTURE_SECURITY_LOG";; *) printf 'presence\\n' >> "$FIXTURE_SECURITY_LOG";; esac\n[ -n "\${FIXTURE_KEYCHAIN_TOKEN:-}" ] || exit 44\ncase " $* " in *" -w "*) printf '%s' "$FIXTURE_KEYCHAIN_TOKEN";; esac\n`, {mode:0o700});
  const claude = path.join(dir,'stubs','claude');
  fs.writeFileSync(claude, '#!/bin/sh\nexec curl -fsS "$ANTHROPIC_BASE_URL/v1/models"\n', {mode:0o700});
  const env = {HOME:path.join(dir,'home'), XDG_STATE_HOME:path.join(dir,'state'), TMPDIR:dir, USER:'fixture', LANG:'C.UTF-8',
    PATH:path.dirname(security)+':'+process.env.PATH, NODE_BIN:process.execPath, CLAUDE_BIN:claude, FIXTURE_SECURITY_LOG:securityLog,
    CROUTER_GATEWAY_PORT:'0', CROUTER_PROVIDER_ASSETS:'0', CROUTER_ALLOW_UNSAFE_HOOKS:'1'};
  const run = (args, override = {}) => exec(process.env.TEST_SHELL || 'sh', [path.join(dir,'bin','crouter'), ...args], {
    cwd:dir, env:{...env,...override}, timeout:12000,
  });
  const standalone = (args, override={}) => exec(process.execPath, [path.join(dir,'bin','crouter-models'), ...args], {
    cwd:dir,env:{...env,...override},timeout:12000,
  });
  return {dir,env,run,standalone,securityLog,cache:provider=>path.join(env.XDG_STATE_HOME,'crouter',`models-${provider}.json`),
    record:provider=>path.join(env.XDG_STATE_HOME,'crouter',`selection-${provider}.json`),
    models:async(provider, override={}, extra=[])=>JSON.parse((await run(['models',provider,'--list',...extra],override)).stdout),
    inventory:async(override={})=>(await run(['_inventory'],override)).stdout.trim().split('\n').map(line=>JSON.parse(line)),
    plan:async(provider,model,override={})=>JSON.parse((await run([provider,'--model',model,'--plan'],override)).stdout),
    gateway:async(override={})=>JSON.parse((await run(['all'],override)).stdout.trim().split('\n').at(-1)).data};
}
function cacheOptions(t, base, extra={}) {
  return {provider:'demo',urls:[base],cacheFile:path.join(temp(t),'catalog.json'),staticModels:['seed'],...extra};
}
function rawCache(options, models, fetchedAt=Date.now()) {
  fs.mkdirSync(path.dirname(options.cacheFile),{recursive:true});
  fs.writeFileSync(options.cacheFile,JSON.stringify({schema_version:2,scope:scopeKey(options),fetched_at:fetchedAt,models}));
}

test('CLI rejects a foreign directory origin before decrypting its inference key', async t => {
  let hits=0;
  const directory=await fixtureServer(t,(req,res)=>{hits++;json(res,rows('foreign'))});
  const inference=await fixtureServer(t,()=>assert.fail('catalog operation contacted inference'));
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_INFERENCE"\nAUTH_MODE=keychain\nAUTH_REFERENCE=fixture-key\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=auth\nMODELS_API_URL="$FIXTURE_DIRECTORY/models"`});
  const env={FIXTURE_DIRECTORY:directory,FIXTURE_INFERENCE:inference,FIXTURE_KEYCHAIN_TOKEN:'synthetic-auth-token'};
  assert.deepEqual(ids(await f.models('demo',env,['--refresh'])),['seed']);
  assert.equal(hits,0); assert.equal(fs.existsSync(f.securityLog),false);
  assert.equal(fs.existsSync(f.cache('demo')),false);
});
test('ambient internal auth-origin variables cannot bless a foreign CLI directory', async t=>{
  let hits=0;
  const directory=await fixtureServer(t,(req,res)=>{hits++;json(res,rows('foreign'))});
  const inference=await fixtureServer(t,()=>assert.fail('inference contacted'));
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_INFERENCE"\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_TOKEN\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=auth\nMODELS_API_URL="$FIXTURE_DIRECTORY/models"`});
  const env={FIXTURE_DIRECTORY:directory,FIXTURE_INFERENCE:inference,FIXTURE_TOKEN:'synthetic-auth-token',CR_MODELS_AUTH_ORIGIN:directory};
  assert.deepEqual(ids(await f.models('demo',env,['--refresh'])),['seed']);assert.equal(hits,0);
});
test('declared same-origin catalog with separate path/query still sends only its required header',async t=>{
  const base=await fixtureServer(t,(req,res)=>{
    assert.equal(req.url,'/catalog?namespace=one');assert.equal(req.headers['x-api-key'],'synthetic-key');
    assert.equal(req.headers.authorization,undefined);json(res,rows('actual'));
  });
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_BASE/inference"\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_TOKEN\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=x-api-key\nMODELS_API_SURFACE=auth\nMODELS_API_URL="$FIXTURE_BASE/catalog?namespace=one"`});
  assert.deepEqual(ids(await f.models('demo',{FIXTURE_BASE:base,FIXTURE_TOKEN:'synthetic-key'},['--refresh'])),['actual']);
});
test('explicit provider declaration can bind a separately authorized directory origin',async t=>{
  let hits=0;
  const directory=await fixtureServer(t,(req,res)=>{hits++;assert.equal(req.headers.authorization,'Bearer fixture-token');json(res,rows('allowed'));});
  const inference=await fixtureServer(t,()=>assert.fail('inference contacted'));
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_INFERENCE"\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_TOKEN\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=auth\nMODELS_API_URL="$FIXTURE_DIRECTORY/models"\nMODELS_AUTH_ORIGIN="$FIXTURE_DIRECTORY"`});
  assert.deepEqual(ids(await f.models('demo',{FIXTURE_DIRECTORY:directory,FIXTURE_INFERENCE:inference,FIXTURE_TOKEN:'fixture-token'})),['allowed']);assert.equal(hits,1);
});
test('authenticated raw transport never silently downgrades a missing or malformed credential',async t=>{
  let hits=0;const base=await fixtureServer(t,(req,res)=>{hits++;json(res,rows('not-authorized'));});
  for(const token of ['', 'white space', 'one\u00a0two', 'one\n']){
    await assert.rejects(requestJson(base,{auth:'bearer',authOrigin:base,token}),/credential/);
  }
  assert.equal(hits,0);
});
test('pre-cancelled catalog read rejects even with a fresh cache or only static seeds',async t=>{
  const base=await fixtureServer(t,()=>assert.fail('pre-cancelled request reached directory'));
  const opts=cacheOptions(t,base);rawCache(opts,[{id:'cached'}]);
  const controller=new AbortController();controller.abort();
  await assert.rejects(loadCatalog({...opts,signal:controller.signal}),/cancelled/);
  await assert.rejects(loadCatalog({provider:'demo',urls:[],staticModels:['seed'],signal:controller.signal}),/cancelled/);
});
test('abort during retry backoff removes its listener and never retries',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;res.writeHead(503);res.end();});
  const controller=new AbortController();const pending=fetchCatalog(base,{signal:controller.signal});
  await new Promise((resolve,reject)=>{const end=Date.now()+2000;function tick(){
    if(hits===1&&getEventListeners(controller.signal,'abort').length===1) return setTimeout(resolve,30);
    if(Date.now()>=end)return reject(new Error('fixture did not reach backoff'));setTimeout(tick,5);
  }tick();});
  controller.abort();await assert.rejects(pending,/cancelled|deadline/);
  assert.equal(hits,1);assert.equal(getEventListeners(controller.signal,'abort').length,0);
});
test('pagination rejects a cyclic cursor before unnecessary requests',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;json(res,{...rows('one'),has_more:true,last_id:'one'});});
  await assert.rejects(fetchCatalog(base),/pagination|cursor|page limit/);assert.equal(hits,2);
});
test('a malformed pagination flag cannot publish an ambiguous partial snapshot',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;json(res,{...rows('partial'),has_more:'false',last_id:'partial'});});
  const opts=cacheOptions(t,base);rawCache(opts,[{id:'good'}]);const before=fs.readFileSync(opts.cacheFile);
  const result=await loadCatalog({...opts,force:true});assert.deepEqual(ids(result.models),['good']);assert.equal(result.stale,true);
  assert.equal(hits,1);assert.deepEqual(fs.readFileSync(opts.cacheFile),before);
});
test('paginated body budget is aggregate, not reset for every page',async t=>{
  let hits=0;const base=await fixtureServer(t,(req,res)=>{hits++;const next=req.url.includes('after_id=one');
    json(res,{data:[{id:next?'two':'one',name:'x'.repeat(430)}],has_more:!next,last_id:next?'two':'one'});});
  await assert.rejects(fetchCatalog(base,{maxBytes:800}),/too large|budget/);assert.equal(hits,2);
});
test('duplicate model metadata cannot widen a known limit across pages or invent zero price',async t=>{
  const base=await fixtureServer(t,(req,res)=>{const next=req.url.includes('after_id=one');
    json(res,{data:[{id:'one',context_length:next?64000:32000,max_output_tokens:next?4096:1024,
      pricing:{prompt:next?0:0.000001,completion:0}}],has_more:!next,last_id:'one'});});
  const [model]=await fetchCatalog(base);assert.equal(model.context_length,32000);assert.equal(model.max_output_tokens,1024);assert.equal(isFree(model),false);
});
test('explicitly unavailable duplicate IDs and restricted non-chat operations cannot enter a directory',()=>{
  const result=normalizeModels({data:[{id:'ok'}, {id:'disabled',disabled:true}, {id:'conflict'},{id:'conflict',enabled:false},
    {id:'batch-operation',operations:[{endpoints:['/v1/messages/batches']}]},
    {id:'fake-chat',operations:[{endpoints:['/v1/embedding-chat']}]},
    {id:'real-chat',operations:[{endpoints:[{path:'/v1/chat/completions'}]}]},
    {id:'bad-output',architecture:{output_modalities:['image']},output_modalities:'text'}]});
  assert.deepEqual(ids(result),['ok','real-chat']);
});
test('normalized catalog metadata has stable array types and re-normalizes identically',()=>{
  const first=normalizeModels([{id:'model',architecture:{input_modalities:{text:true},output_modalities:['text',17]},
    effort:{supported_levels:['high',false,'high']},supported_parameters:['tools',7,'tools']}]);
  assert.deepEqual(first[0].input_modalities,[]);assert.deepEqual(first[0].output_modalities,['text']);
  assert.deepEqual(first[0].effort_levels,['high']);assert.deepEqual(first[0].supported_parameters,['tools']);
  assert.deepEqual(normalizeModels(first),first);
});
test('oversized normalized snapshot cannot replace a usable on-disk catalog',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,{data:Array.from({length:35000},(_,i)=>({id:'model-'+i}))}));
  const opts=cacheOptions(t,base);rawCache(opts,[{id:'good'}]);const before=fs.readFileSync(opts.cacheFile);
  const result=await loadCatalog({...opts,force:true});assert.equal(result.stale,true);assert.deepEqual(ids(result.models),['good']);
  assert.deepEqual(fs.readFileSync(opts.cacheFile),before);
});
test('readers reject hard-linked cache files and a path replaced after lstat',t=>{
  const opts=cacheOptions(t,'http://127.0.0.1:1');rawCache(opts,[{id:'good'}]);
  const foreign=opts.cacheFile+'.foreign';rawCache({...opts,cacheFile:foreign},[{id:'foreign'}]);
  fs.unlinkSync(opts.cacheFile);fs.linkSync(foreign,opts.cacheFile);assert.equal(readCatalogCache(opts),null);
  fs.unlinkSync(opts.cacheFile);rawCache(opts,[{id:'good'}]);
  const old=fs.lstatSync;let swapped=false;
  fs.lstatSync=function(file,...args){const st=old(file,...args);if(file===opts.cacheFile&&!swapped){
    swapped=true;fs.renameSync(file,file+'.previous');fs.symlinkSync(foreign,file);
  }return st;};
  try {assert.equal(readCatalogCache(opts),null);assert.equal(swapped,true);}finally{fs.lstatSync=old;}
});
test('cache writer leaves an unexpected linked destination untouched',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,rows('new')));const opts=cacheOptions(t,base);
  const foreign=opts.cacheFile+'.foreign';rawCache({...opts,cacheFile:foreign},[{id:'foreign'}]);const before=fs.readFileSync(foreign);
  fs.symlinkSync(foreign,opts.cacheFile);const result=await loadCatalog({...opts,force:true});
  assert.equal(result.source,'remote');assert.equal(result.cache_write_failed,true);assert.equal(fs.lstatSync(opts.cacheFile).isSymbolicLink(),true);
  assert.deepEqual(fs.readFileSync(foreign),before);
});
test('slow old refresh cannot replace a newer completed CLI snapshot',async t=>{
  let first,entered;const ready=new Promise(resolve=>{entered=resolve});let count=0;
  const base=await fixtureServer(t,(_req,res)=>{if(++count===1){first=res;entered();}else json(res,rows('new'));});
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_DISCOVERY=remote`});const env={FIXTURE_BASE:base};
  const pending=f.models('demo',env,['--refresh']);await ready;
  assert.deepEqual(ids(await f.models('demo',env,['--refresh'])),['new']);json(first,rows('old'));
  assert.deepEqual(ids(await pending),['old']);assert.deepEqual(ids(await f.models('demo',env)),['new']);assert.equal(count,2);
});
test('cache producer and authenticated public-directory gateway share the same endpoint scope',async t=>{
  let hits=0;const base=await fixtureServer(t,(req,res)=>{hits++;assert.equal(req.url,'/v1/models');assert.equal(req.headers.authorization,undefined);
    json(res,{data:[{id:'public-model',context_length:32000,max_output_tokens:2048}]});});
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_BASE\${FIXTURE_SOURCE_PATH:-}"\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_TOKEN\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=none\nMODELS_API_SURFACE=public\nMODELS_API_URL="$FIXTURE_BASE/v1/models"`});const env={FIXTURE_BASE:base,FIXTURE_TOKEN:'first-fixture-token'};
  await f.models('demo',env,['--refresh']);assert.equal((await f.inventory(env))[0].models.find(m=>m.id==='public-model').verification,'catalog-only');
  for(const token of ['first-fixture-token','rotated-fixture-token']){
    const row=(await f.gateway({...env,FIXTURE_TOKEN:token})).find(r=>r.id==='demo/public-model');
    assert.equal(row?.verification,'catalog-only');assert.equal(row?.context_length,32000);assert.equal(row?.max_output_tokens,2048);
  }
  assert.equal((await f.gateway({...env,FIXTURE_SOURCE_PATH:'/different'})).some(r=>r.id==='demo/public-model'),false);
  assert.equal(hits,1);
});
test('a public directory cannot annotate a model routed to a separate exact local endpoint',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,{data:[{id:'alternate',context_length:11,max_output_tokens:7}]}));
  const alternate=await fixtureServer(t,()=>assert.fail('inference was contacted'));
  const f=fixtureCli(t,{demo:`MODEL=seed\nMODEL_ALIASES=alternate\nMODEL_ENDPOINT_OVERRIDES="alternate=$FIXTURE_ALTERNATE"\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_DISCOVERY=remote`});const env={FIXTURE_BASE:base,FIXTURE_ALTERNATE:alternate};
  await f.models('demo',env,['--refresh']);const row=(await f.gateway(env)).find(r=>r.id==='demo/alternate');assert.ok(row);assert.equal(row.context_length,undefined);assert.equal(row.max_output_tokens,undefined);
});
test('API-bound cache cannot annotate a plan-routed selection or homepage when a different plan is ready',async t=>{
  let hits=0;const base=await fixtureServer(t,(req,res)=>{hits++;assert.equal(req.url,'/catalog');assert.equal(req.headers.authorization,'Bearer fixture-api');
    json(res,{data:[{id:'seed',context_length:32000,max_output_tokens:2048},{id:'api-only'}]});});
  const f=fixtureCli(t,{demo:`MODEL=seed\nCONTEXT_TOKENS=65536\nBASE_URL="$FIXTURE_BASE/plan"\nAUTH_MODE=surfaces\nPLAN_URL="$FIXTURE_BASE/plan"\nPLAN_KEY_ENV=FIXTURE_PLAN\nAPI_URL="$FIXTURE_BASE/api"\nAPI_KEY_ENV=FIXTURE_API\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=api\nMODELS_API_URL="$FIXTURE_BASE/catalog"`});
  const env={FIXTURE_BASE:base,FIXTURE_API:'fixture-api'};await f.models('demo',env,['--refresh']);
  assert.equal((await f.plan('demo','seed',env)).contextTokens,32000);
  const planEnv={...env,FIXTURE_PLAN:'fixture-plan'};
  assert.equal((await f.plan('demo','seed',planEnv)).contextTokens,65536);
  assert.equal((await f.inventory(planEnv))[0].models.some(row=>row.id==='api-only'),false);
  assert.equal((await f.gateway(planEnv)).some(row=>row.id==='demo/api-only'),false);assert.equal(hits,1);
  assert.equal(fs.existsSync(f.securityLog),false);
});
test('account-live policy never consumes old disk metadata even in no-network launch planning',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;json(res,rows('gemini-current'));});
  const f=fixtureCli(t,{antigravity:`MODEL=gemini-seed\nCONTEXT_TOKENS=65536\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_ACCOUNT_LIVE=1\nMODELS_DISCOVERY=remote\nMODELS_API_URL="$FIXTURE_BASE/v1/models"\nMODELS_API_AUTH=none\nMODELS_API_SURFACE=public`});
  const opts={...catalogOptions({CR_PROVIDER:'antigravity',CR_CATALOG_SOURCE_URL:base,CR_MODELS_API_URL:base+'/v1/models',CR_MODELS_API_AUTH:'none',CR_MODELS_API_SURFACE:'public'}),cacheFile:f.cache('antigravity')};
  rawCache(opts,[{id:'gemini-seed',context_length:1,max_output_tokens:1},{id:'gemini-old'}]);
  const env={FIXTURE_BASE:base,CR_ACCOUNT_LIVE_NETWORK:'0'};
  const plan=await f.plan('antigravity','gemini-seed',env);assert.equal(plan.contextTokens,65536);assert.equal(plan.maxOutputTokens,null);assert.equal(hits,0);
});
test('ambient account-live flag cannot opt out of a provider-declared account policy',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;json(res,rows('gemini-current'));});
  const f=fixtureCli(t,{antigravity:`MODEL=gemini-seed\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_ACCOUNT_LIVE=1\nMODELS_DISCOVERY=remote\nMODELS_API_URL="$FIXTURE_BASE/v1/models"\nMODELS_API_AUTH=none\nMODELS_API_SURFACE=public`});
  const opts={...catalogOptions({CR_PROVIDER:'antigravity',CR_CATALOG_SOURCE_URL:base,CR_MODELS_API_URL:base+'/v1/models',CR_MODELS_API_AUTH:'none',CR_MODELS_API_SURFACE:'public'}),cacheFile:f.cache('antigravity')};
  rawCache(opts,[{id:'gemini-old'}]);const env={FIXTURE_BASE:base,CR_ACCOUNT_LIVE_NETWORK:'0',CR_MODELS_ACCOUNT_LIVE:'0'};
  assert.deepEqual(await f.models('antigravity',env),[]);assert.deepEqual((await f.inventory(env))[0].models,[]);assert.equal(hits,0);
});
test('account-live rejects a partial page and a contradictory disabled ID',async t=>{
  let body={data:[{id:'gemini-active'},{id:'gemini-active',disabled:true},{id:'gemini-valid'}]};
  const base=await fixtureServer(t,(_req,res)=>json(res,body));
  const env={CR_PROVIDER:'antigravity',CR_MODELS_ACCOUNT_LIVE:'1',CR_CATALOG_SOURCE_URL:base,CR_MODELS_API_URL:base+'/v1/models',CR_MODELS_API_AUTH:'none'};
  assert.deepEqual(ids((await loadAccountLiveCatalog(env)).models),['gemini-valid']);
  body={...rows('gemini-partial'),has_more:true,last_id:'gemini-partial'};
  const partial=await loadAccountLiveCatalog(env);assert.deepEqual(partial.models,[]);assert.equal(partial.status,'unknown');
});
test('standalone catalog selection never persists directory-derived token limits as unscoped state',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,{data:[{id:'model',context_length:32000,max_output_tokens:4096}]}));
  const f=fixtureCli(t,{demo:`MODEL=model\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_DISCOVERY=remote`});
  await f.standalone(['--provider','demo','--set','model'],{CR_PROVIDER:'demo',CR_BASE_URL:base,CR_MODELS_API_AUTH:'none'});
  const record=JSON.parse(fs.readFileSync(f.record('demo')));assert.equal(record.context_length,null);assert.equal(record.max_output_tokens,null);
});

test('catalog dispatcher cannot override the already selected provider or publish into another provider cache',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;json(res,rows('demo-only'));});
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=none\nMODELS_DISCOVERY=remote`,other:'MODEL=other\nBASE_URL=http://127.0.0.1:9\nAUTH_MODE=none\nMODELS_DISCOVERY=static'});
  await assert.rejects(f.run(['models','demo','--provider','other','--list'],{FIXTURE_BASE:base}),/provider/);
  assert.equal(hits,0);assert.equal(fs.existsSync(f.cache('other')),false);
  await assert.rejects(f.standalone(['--provider','other','--list'],{CR_PROVIDER:'demo',CR_BASE_URL:base}),/provider/);
  assert.equal(hits,0);
});
test('current and help are model-state operations, not authorization to decrypt directory credentials',async t=>{
  const base=await fixtureServer(t,()=>assert.fail('metadata-only command reached directory'));
  const f=fixtureCli(t,{demo:`MODEL=seed\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=keychain\nAUTH_REFERENCE=fixture-key\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=auth`});
  const env={FIXTURE_BASE:base,FIXTURE_KEYCHAIN_TOKEN:'fixture-token'};
  assert.equal((await f.run(['models','demo','--current'],env)).stdout.trim(),'(none)');
  assert.match((await f.run(['models','demo','--help'],env)).stdout,/usage/);
  assert.equal(fs.existsSync(f.securityLog),false);
});
test('explicit account rejection invalidates a fresh directory for all passive consumers but retains offline bytes',async t=>{
  let denied=false,hits=0;const base=await fixtureServer(t,(_req,res)=>{hits++;res.writeHead(denied?401:200);
    json(res,denied?rows():{data:[{id:'seed',context_length:32000,max_output_tokens:2048},{id:'account-only'}]});});
  const f=fixtureCli(t,{demo:`MODEL=seed\nCONTEXT_TOKENS=65536\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_TOKEN\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=auth`});
  const env={FIXTURE_BASE:base,FIXTURE_TOKEN:'fixture-token'};await f.models('demo',env,['--refresh']);const before=fs.readFileSync(f.cache('demo'));
  assert.equal((await f.plan('demo','seed',env)).contextTokens,32000);
  denied=true;const rejected=await f.run(['models','demo','--list','--refresh'],env);assert.match(rejected.stderr,/offline cache.*stale/);
  assert.deepEqual(fs.readFileSync(f.cache('demo')),before);
  assert.equal((await f.inventory(env))[0].models.find(row=>row.id==='account-only').verification,'stale-catalog');
  assert.equal((await f.plan('demo','seed',env)).contextTokens,65536);
  assert.equal((await f.gateway(env)).some(row=>row.id==='demo/account-only'),false);
  assert.equal(hits,2);
  denied=false;await f.models('demo',env,['--refresh']);assert.equal((await f.plan('demo','seed',env)).contextTokens,32000);
  assert.equal((await f.gateway(env)).some(row=>row.id==='demo/account-only'),true);assert.equal(hits,3);
});
test('catalog metadata for a logical tier cannot tighten a separately mapped upstream model',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,{data:[{id:'seed',context_length:11,max_output_tokens:7},{id:'actual',context_length:40000}]}));
  const f=fixtureCli(t,{demo:`MODEL=seed\nCONTEXT_TOKENS=65536\nBASE_URL="$FIXTURE_BASE"\nAUTH_MODE=surfaces\nAPI_URL="$FIXTURE_BASE"\nAPI_KEY_ENV=FIXTURE_TOKEN\nAPI_MODEL=actual\nMODELS_DISCOVERY=remote\nMODELS_API_AUTH=bearer\nMODELS_API_SURFACE=api`});
  const env={FIXTURE_BASE:base,FIXTURE_TOKEN:'fixture-token'};await f.models('demo',env,['--refresh']);
  assert.equal((await f.plan('demo','seed',env)).contextTokens,65536);
  assert.equal((await f.inventory(env))[0].models.find(row=>row.id==='seed').verification,'declared-only');
  const row=(await f.gateway(env)).find(row=>row.id==='demo/seed');assert.equal(row.context_length,65536);assert.equal(row.max_output_tokens,undefined);
});

test('retrying an interrupted page consumes the same aggregate body budget',async t=>{
  let hits=0;const base=await fixtureServer(t,(_req,res)=>{
    hits++;
    if(hits===1){res.writeHead(200,{'content-length':600});res.write('x'.repeat(500));setTimeout(()=>res.destroy(),20);return;}
    json(res,{data:[{id:'large',name:'x'.repeat(400)}]});
  });
  await assert.rejects(fetchCatalog(base,{maxBytes:800}),/too large|budget/);assert.equal(hits,2);
});
test('catalog publications leave a live claim untouched and recover a verified dead cache writer',async t=>{
  const base=await fixtureServer(t,(_req,res)=>json(res,rows('current')));const opts=cacheOptions(t,base),claim=opts.cacheFile+'.publishing';
  const live=`catalog-${process.pid}-${'a'.repeat(32)}`;fs.symlinkSync(live,claim);
  const blocked=await loadCatalog({...opts,force:true});assert.equal(blocked.cache_write_failed,true);assert.equal(fs.readlinkSync(claim),live);
  assert.equal(fs.existsSync(opts.cacheFile),false);fs.unlinkSync(claim);
  const child=require('node:child_process').spawn(process.execPath,['-e','']);const pid=child.pid;await once(child,'exit');
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  const dead=`catalog-${pid}-${'b'.repeat(32)}`;fs.symlinkSync(dead,claim);
  const recovered=await loadCatalog({...opts,force:true});assert.equal(recovered.cache_write_failed,undefined);
  assert.equal(fs.statSync(opts.cacheFile).mode&0o777,0o600);assert.deepEqual(ids(readCatalogCache(opts).models),['current']);
  assert.deepEqual(fs.readdirSync(path.dirname(opts.cacheFile)),[path.basename(opts.cacheFile)]);
});
test('older rejection cannot stale a newer success, and the failed reader can use that same-scope fallback',async t=>{
  let first,entered;const ready=new Promise(resolve=>{entered=resolve});let hits=0;
  const base=await fixtureServer(t,(_req,res)=>{if(++hits===1){first=res;entered();}else json(res,rows('new'));});
  const opts=cacheOptions(t,base),started=Date.now()-1000;
  const pending=loadCatalog({...opts,force:true,now:started});await ready;
  assert.deepEqual(ids((await loadCatalog({...opts,force:true})).models),['new']);
  first.writeHead(401);first.end('{}');const fallback=await pending;
  assert.equal(fallback.stale,true);assert.deepEqual(ids(fallback.models),['new']);
  const cached=readCatalogCache(opts);assert.equal(cached.stale,false);assert.deepEqual(ids(cached.models),['new']);assert.equal(hits,2);
});
