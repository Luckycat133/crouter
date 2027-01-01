'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const source=path.resolve(__dirname,'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-local-catalog-test-'));
const root=path.join(temp,'repo'), home=path.join(temp,'home'), fakebin=path.join(temp,'bin');
for(const dir of [root,home,fakebin]) fs.mkdirSync(dir,{recursive:true});
for(const dir of ['bin','lib','providers']) fs.cpSync(path.join(source,dir),path.join(root,dir),{recursive:true});
fs.copyFileSync(path.join(source,'VERSION'),path.join(root,'VERSION'));
const marker=path.join(temp,'forbidden');
for(const name of ['security','claude','ollama','splash','python','llama-server']) {
  fs.writeFileSync(path.join(fakebin,name),'#!/bin/sh\nprintf forbidden >> "$TEST_FORBIDDEN"\nexit 91\n',{mode:0o755});
}
// A cloud declaration would execute immediately if the exporter enumerated it.
fs.writeFileSync(path.join(root,'providers','cloud-sentinel.sh'),'printf cloud >> "$TEST_FORBIDDEN"\nexit 92\n');
for(const provider of ['splash','llama-cpp','mlx-vlm','bonsai','ollama','omlx']) {
  fs.appendFileSync(path.join(root,'providers',provider+'.sh'),'\nAUTH_MODE=command\nAUTH_REFERENCE=\'printf credential >> "$TEST_FORBIDDEN"\'\nPRE_START=\'printf startup >> "$TEST_FORBIDDEN"\'\n');
}
fs.appendFileSync(path.join(root,'providers','splash.sh'),'\nMODEL_EFFORT_OVERRIDES=\'inkling=max inkling-2-mini=max\'\n');
const profiles=path.join(temp,'profiles.json');
fs.writeFileSync(profiles,JSON.stringify({schema:1,models:[
  {provider:'splash',id:'my-org/new-model',source:'${UNMOUNTED_TEST_DISK}/private/model',contextTokens:123456,maxOutputTokens:8192,effort:'high'},
  {provider:'splash',id:'inkling',source:'/absent/overrides-alias'},
  {provider:'splash',id:'inkling-2-mini',source:'/absent/overrides-preset'},
  {provider:'mlx-vlm',id:'new-unknown',source:'/absent/unknown'}
]}));
const env={HOME:home,XDG_CONFIG_HOME:path.join(home,'.config'),XDG_STATE_HOME:path.join(home,'.local/state'),
  PATH:fakebin+path.delimiter+process.env.PATH,NODE_BIN:process.execPath,TEST_FORBIDDEN:marker,CROUTER_LOCAL_MODELS_FILE:profiles};
function run(extra={},args=['models','--local-json']) {
  return new Promise((resolve,reject)=>{
    const started=Date.now();
    const child=spawn(process.env.TEST_SHELL || 'sh',[path.join(root,'bin/crouter'),...args],{env:{...env,...extra}});
    let stdout='',stderr='';
    child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    const timeout=setTimeout(()=>{child.kill();reject(new Error('catalog exceeded 20 seconds'));},20000);
    child.on('error',reject);child.on('close',code=>{clearTimeout(timeout);resolve({code,stdout,stderr,elapsed:Date.now()-started});});
  });
}
let server,songeServer,omlxServer;const sockets=new Set();
(async()=>{
  const calls=[];
  const songeCalls=[];
  const omlxCalls=[];
  songeServer=http.createServer((req,res)=>{
    songeCalls.push({url:req.url,method:req.method,authorization:req.headers.authorization});
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({data:[{id:'songe/qwen3.6-35b-a3b',context_length:262144},{id:'another/model',context_length:true,max_output_tokens:[4096]},{id:'songe/other-public-name',root:'publisher/other-dense-model',context_length:262144}]}));
  });
  await new Promise(resolve=>songeServer.listen(0,'127.0.0.1',resolve));
  env.SONGE_URL=`http://127.0.0.1:${songeServer.address().port}`;
  env.SONGE_UPSTREAM_MODEL='songe/qwen3.6-35b-a3b';
  omlxServer=http.createServer((req,res)=>{
    omlxCalls.push({url:req.url,method:req.method,authorization:req.headers.authorization});
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({object:'list',data:[{id:'DeepSeek-V4.1-Flash-1214',object:'model',model_type:'vlm',max_model_len:1048576},{id:'Qwen3.5-35B-MLX',object:'model',max_model_len:262144}]}));
  });
  await new Promise(resolve=>omlxServer.listen(0,'127.0.0.1',resolve));
  env.OMLX_URL=`http://127.0.0.1:${omlxServer.address().port}`;
  server=http.createServer((req,res)=>{
    calls.push({url:req.url,method:req.method,authorization:req.headers.authorization});
    let body='';req.on('data',x=>body+=x);req.on('end',()=>{
      res.setHeader('Content-Type','application/json');
      if(req.url==='/api/tags'&&req.method==='GET') res.end(JSON.stringify({models:[
        {name:'custom/local:small'}, {name:'custom/unknown:latest'},
        {name:'inkling-2-mini-unbound-v3:latest'}, {name:'qwen4-uncensored:35b-a3b-mlx:latest'}]}));
      else if(req.url==='/api/show'&&req.method==='POST') {
        const model=JSON.parse(body).model;
        res.end(JSON.stringify(model==='custom/local:small'?{parameters:'num_ctx 32768\n',capabilities:['completion','vision'],model_info:{'x.context_length':999999}}:
          model==='custom/unknown:latest'?{model_info:{'x.context_length':999999}}:{capabilities:['completion']}));
      } else {res.statusCode=500;res.end('{}');}
    });
  });
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}/v1/models`;
  const result=await run({OLLAMA_MODELS_URL:url});assert.equal(result.code,0,result.stderr);
  const doc=JSON.parse(result.stdout), rows=new Map(doc.models.map(row=>[row.id,row]));
  assert.equal(doc.incompleteProviders,undefined);
  assert.equal(doc.schema,1);assert.equal(doc.version,fs.readFileSync(path.join(root,'VERSION'),'utf8').trim());assert.ok(Date.parse(doc.generatedAt));
  assert.deepEqual(new Set(doc.models.map(x=>x.provider)),new Set(['splash','llama-cpp','mlx-vlm','bonsai','ollama','songe','omlx']));
  assert.equal(rows.get('omlx/DeepSeek-V4.1-Flash-1214').context_length,1048576);
  assert.equal(rows.get('omlx/Qwen3.5-35B-MLX').context_length,262144);
  for(const call of omlxCalls)assert.deepEqual(call,{url:'/v1/models',method:'GET',authorization:undefined});
  assert.equal(rows.get('songe/hauhau/qwen3.6-35b-a3b').context_length,262144);
  assert.ok(rows.has('songe/another/model'));
  assert.equal(rows.get('songe/publisher/other-dense-model').context_length,262144);
  assert.ok(!rows.has('songe/songe/other-public-name'),'public aliases never replace native usage identity');
  assert.ok(!rows.has('songe/songe/qwen3.6-35b-a3b'),'internal learning alias stays internal');
  assert.equal(rows.get('songe/another/model').context_length,undefined);
  assert.equal(rows.get('songe/another/model').max_output_tokens,undefined);
  for(const call of songeCalls)assert.deepEqual(call,{url:'/v1/models',method:'GET',authorization:undefined});
  for(const id of ['inkling-2-mini','hauhau/qwen3.6-35b-a3b','splash/qwen3.8-27b','splash-huihui/qwen3.8-27b','inkling-2-mini-unbound-v3','splash/qwen4-35b-a3b']) assert.ok(rows.has('splash/'+id),id);
  assert.equal(rows.get('splash/my-org/new-model').context_length,123456);
  assert.equal(rows.get('splash/my-org/new-model').max_output_tokens,8192);
  assert.equal(rows.get('splash/my-org/new-model').effort,'high');
  for(const id of ['splash/inkling','splash/inkling-2-mini','mlx-vlm/new-unknown','ollama/custom/unknown:latest']) {
    assert.ok(rows.has(id));for(const key of ['context_length','max_output_tokens','effort','input_modalities']) assert.equal(rows.get(id)[key],undefined,id+' '+key);
  }
  assert.equal(rows.get('ollama/custom/local:small').context_length,32768);
  assert.deepEqual(rows.get('ollama/custom/local:small').input_modalities,['text','image']);
  assert.ok(rows.has('ollama/inkling-2-mini-unbound-v3'));assert.ok(!rows.has('ollama/inkling-2-mini-unbound-v3:latest'));
  assert.ok(rows.has('ollama/qwen4-uncensored:35b-a3b-mlx'));assert.ok(!rows.has('ollama/qwen4-uncensored:35b-a3b-mlx:latest'));
  assert.equal(rows.get('splash/splash/qwen3.8-27b').context_length,262144);
  assert.equal(rows.get('splash/splash/qwen4-35b-a3b').context_length,1048576);
  assert.equal(rows.get('llama-cpp/inkling-2-mini-unbound-v3').context_length,524288);
  assert.equal(rows.get('ollama/qwen4-uncensored:35b-a3b-mlx').max_output_tokens,undefined,'client fallback is not a model capability');
  for(const call of calls) {assert.ok(['/api/tags','/api/show'].includes(call.url));assert.equal(call.authorization,undefined);}
  for(const secret of ['/absent','private/model','UNMOUNTED_TEST_DISK','AUTH_REFERENCE','credential']) assert.ok(!result.stdout.includes(secret));
  const beforeDisabled=calls.length;
  const disabled=await run({OLLAMA_MODELS_URL:url,CROUTER_DISABLED_PROVIDERS:'ollama'});
  assert.equal(disabled.code,0,disabled.stderr);
  assert.ok(!JSON.parse(disabled.stdout).models.some(x=>x.provider==='ollama'));
  assert.ok(!(JSON.parse(disabled.stdout).incompleteProviders||[]).includes('ollama'));
  assert.equal(calls.length,beforeDisabled,'disabled provider must not receive metadata requests');
  const blockedLaunch=await run({CROUTER_DISABLED_PROVIDERS:'ollama'},['ollama','--check']);
  assert.notEqual(blockedLaunch.code,0);assert.match(blockedLaunch.stderr,/provider 'ollama' is disabled/);
  const sameModelRows=[
    {id:'songe/exposed-small',root:'publisher/shared',context_length:32768,max_output_tokens:16384},
    {id:'songe/exposed-large',root:'publisher/shared',context_length:131072,max_output_tokens:4096},
    {id:'songe/exposed-unknown',root:'publisher/shared'},
    {id:'songe/separate',root:'publisher/separate',context_length:65536,max_output_tokens:8192}
  ];
  songeServer.removeAllListeners('request');
  let responseRows=sameModelRows;
  songeServer.on('request',(req,res)=>{
    songeCalls.push({url:req.url,method:req.method,authorization:req.headers.authorization});
    res.end(JSON.stringify({data:responseRows}));
  });
  for(const order of [sameModelRows,[...sameModelRows].reverse()]) {
    responseRows=order;
    const aliased=await run({CROUTER_DISABLED_PROVIDERS:'ollama'});
    assert.equal(aliased.code,0,aliased.stderr);
    const payload=JSON.parse(aliased.stdout);
    assert.equal(payload.incompleteProviders,undefined);
    const shared=payload.models.filter(x=>x.id==='songe/publisher/shared');
    assert.equal(shared.length,1,'public aliases export the same canonical model exactly once');
    assert.equal(shared[0].context_length,32768,'one public alias must not widen the canonical context or erase it');
    assert.equal(shared[0].max_output_tokens,4096,'one public alias must not widen the canonical output cap or erase it');
    const separate=payload.models.find(x=>x.id==='songe/publisher/separate');
    assert.equal(separate.context_length,65536);
    assert.equal(separate.max_output_tokens,8192);
  }
  responseRows=[{id:'songe/conflicted',root:'publisher/first'},{id:'songe/conflicted',root:'publisher/second'},{id:'songe/valid',root:'publisher/valid'}];
  const ambiguousSonge=await run({CROUTER_DISABLED_PROVIDERS:'ollama'});
  assert.equal(ambiguousSonge.code,0,ambiguousSonge.stderr);
  const ambiguousPayload=JSON.parse(ambiguousSonge.stdout);
  assert.deepEqual(ambiguousPayload.incompleteProviders,['songe']);
  assert.ok(!ambiguousPayload.models.some(row=>['songe/publisher/first','songe/publisher/second'].includes(row.id)));
  assert.ok(ambiguousPayload.models.some(row=>row.id==='songe/publisher/valid'));
  responseRows=sameModelRows;
  const beforeSonge=songeCalls.length;
  const beforeOmlx=omlxCalls.length;
  const disabledMany=await run({OLLAMA_MODELS_URL:url,CROUTER_DISABLED_PROVIDERS:'ollama songe splash omlx'});
  assert.equal(disabledMany.code,0,disabledMany.stderr);
  assert.ok(!JSON.parse(disabledMany.stdout).models.some(x=>['ollama','songe','splash','omlx'].includes(x.provider)));
  assert.equal(songeCalls.length,beforeSonge);assert.equal(omlxCalls.length,beforeOmlx);assert.equal(calls.length,beforeDisabled);
  const count=calls.length;
  const rejected=await run({OLLAMA_MODELS_URL:'https://example.invalid/v1/models'});
  assert.equal(rejected.code,0,rejected.stderr);assert.deepEqual(JSON.parse(rejected.stdout).incompleteProviders,['ollama']);assert.equal(calls.length,count);
  const missing=await run({OLLAMA_MODELS_URL:'http://127.0.0.1:1/v1/models'});assert.equal(missing.code,0,missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout).incompleteProviders,['ollama']);
  assert.ok(JSON.parse(missing.stdout).models.some(x=>x.id==='splash/my-org/new-model'));
  const extra=await run({OLLAMA_MODELS_URL:url},['models','--local-json','unexpected']);assert.notEqual(extra.code,0);assert.equal(calls.length,count);
  server.removeAllListeners('request');server.on('request',(req,res)=>{if(req.url==='/api/tags')res.end(JSON.stringify({models:Array.from({length:100},(_,i)=>({name:'timeout-'+i}))}));});
  const stalled=await run({OLLAMA_MODELS_URL:url});assert.equal(stalled.code,0,stalled.stderr);assert.ok(stalled.elapsed<15000,'stalled catalog elapsed '+stalled.elapsed+'ms');
  assert.equal(JSON.parse(stalled.stdout).incompleteProviders,undefined,'show failures do not make a complete names inventory incomplete');
  assert.ok(JSON.parse(stalled.stdout).models.some(x=>x.id==='ollama/timeout-99'));
  for(const body of [{}, {models:'not-an-array'}, {models:[{name:'invalid model'}]}, {models:Array.from({length:2049},(_,i)=>({name:'many-'+i}))}]) {
    server.removeAllListeners('request');server.on('request',(_req,res)=>res.end(JSON.stringify(body)));
    const partial=await run({OLLAMA_MODELS_URL:url});assert.equal(partial.code,0,partial.stderr);
    assert.deepEqual(JSON.parse(partial.stdout).incompleteProviders,['ollama']);
  }
  server.removeAllListeners('request');server.on('request',(_req,res)=>res.end(JSON.stringify({models:[]})));
  const empty=await run({OLLAMA_MODELS_URL:url});assert.equal(JSON.parse(empty.stdout).incompleteProviders,undefined,'empty successful inventory is complete');
  server.removeAllListeners('request');server.on('request',()=>{});
  const tagsTimeout=await run({OLLAMA_MODELS_URL:url});assert.deepEqual(JSON.parse(tagsTimeout.stdout).incompleteProviders,['ollama']);
  server.removeAllListeners('request');server.on('request',(_req,res)=>res.end(JSON.stringify({models:[]})));
  const songeOffline=await run({OLLAMA_MODELS_URL:url,SONGE_URL:'http://127.0.0.1:1'});
  assert.deepEqual(JSON.parse(songeOffline.stdout).incompleteProviders,['songe']);
  assert.ok(JSON.parse(songeOffline.stdout).models.some(x=>x.id==='songe/hauhau/qwen3.6-35b-a3b'));
  const omlxOffline=await run({OLLAMA_MODELS_URL:url,OMLX_URL:'http://127.0.0.1:1'});
  assert.deepEqual(JSON.parse(omlxOffline.stdout).incompleteProviders,['omlx']);
  assert.ok(JSON.parse(omlxOffline.stdout).models.some(x=>x.id==='omlx/DeepSeek-V4.1-Flash-1214'));
  assert.ok(!fs.existsSync(marker),'credentials, cloud, inference or start command was invoked');
  console.log('local catalog: dispatcher, all seven providers, offline profiles, aliases, metadata safety and bounded timeout passed');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const socket of sockets) socket.destroy();if(server)server.close();if(songeServer)songeServer.close();if(omlxServer)omlxServer.close();fs.rmSync(temp,{recursive:true,force:true});
});
