'use strict';
// Real crouter CLI against ephemeral loopback metadata fixtures only.
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const ROOT=path.resolve(__dirname,'..'),MODEL='fixture-omlx-model';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-omlx-meta-'));
 const home=path.join(dir,'home');fs.mkdirSync(home);
 const claude=path.join(dir,'claude');
 fs.writeFileSync(claude,'#!/bin/sh\nprintf "CLAUDE|%s|%s|%s\\n" "$ANTHROPIC_MODEL" "${CLAUDE_CODE_MAX_CONTEXT_TOKENS:-unknown}" "$ANTHROPIC_BASE_URL"\n',{mode:0o700});
 const calls=[];
 let health={status:'healthy',pid:process.pid,default_model:MODEL,engine_pool:{model_count:1,loaded_count:1}};
 let catalog={data:[{id:MODEL,max_model_len:8192}]};
 let onHealth=null,onCatalog=null,onMessages=null;
 const server=http.createServer((req,res)=>{
   const call={path:req.url,time:Date.now(),method:req.method};calls.push(call);req.resume();
   const send=(status,body)=>{if(!res.destroyed){res.writeHead(status,{'content-type':'application/json'});res.end(typeof body==='string'?body:JSON.stringify(body));}};
   if(req.url==='/health'){if(onHealth)onHealth(send,call);else send(200,health);}
   else if(req.url==='/v1/models'){if(onCatalog)onCatalog(send,call);else send(200,catalog);}
   else if(req.url==='/v1/messages'&&onMessages)onMessages(send,call);
   else send(404,{error:'fixture route'});
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 const disabled=fs.readdirSync(path.join(ROOT,'providers')).filter(f=>f.endsWith('.sh')&&f!=='omlx.sh').map(f=>f.slice(0,-3)).join(' ');
 const active=new Set();
 function run(args,env={}){
   return new Promise((resolve,reject)=>{
     const child=spawn(process.env.TEST_SHELL||'sh',[path.join(ROOT,'bin/crouter'),...args],{env:{
       PATH:process.env.PATH,HOME:home,XDG_CONFIG_HOME:path.join(home,'config'),XDG_STATE_HOME:path.join(home,'state'),XDG_CACHE_HOME:path.join(home,'cache'),TMPDIR:dir,
       USER:'fixture',NODE_BIN:process.execPath,CLAUDE_BIN:claude,OMLX_URL:origin,OMLX_MODEL:MODEL,OMLX_METRICS:'0',OMLX_AUTO_START:'0',CROUTER_DISABLED_PROVIDERS:disabled,...env,
     },stdio:['ignore','pipe','pipe']});
     active.add(child);let stdout='',stderr='';
     child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
     const timer=setTimeout(()=>{child.kill('SIGTERM');reject(Error('fixture CLI did not settle'));},12000);
     child.on('error',reject);child.on('exit',(code,signal)=>{clearTimeout(timer);active.delete(child);resolve({code,signal,stdout,stderr});});
   });
 }
 t.after(async()=>{for(const child of active)child.kill('SIGTERM');server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
 return {run,origin,calls,dir,setHealth(x){health=x;onHealth=null;},setCatalog(x){catalog=x;onCatalog=null;},
    health(fn){onHealth=fn;},catalog(fn){onCatalog=fn;},messages(fn){onMessages=fn;},launch(env={}){return run(['omlx','--once','-p','fixture'],env);}};
}
const launched=r=>r.stdout.includes('CLAUDE|');
function failed(r){assert.notEqual(r.code,0,r.stdout+'\n'+r.stderr);assert.equal(launched(r),false);}

test('oMLX exact origin validated before every CLI consumer, not just launch',async t=>{
 const f=await fixture(t);
 for(const args of [['models','omlx','--list'],['doctor','omlx'],['all','--check']])await t.test(args.join(' '),async()=>{
   const before=f.calls.length;
   const r=await f.run(args,{OMLX_URL:f.origin+'/wrong-path'});
   assert.notEqual(r.code,0,r.stdout+'\n'+r.stderr);
   assert.equal(f.calls.length,before);
 });
});
test('oMLX health identity and immutable catalog handshake',async t=>{
 const f=await fixture(t);
 await t.test('doctor does not call foreign JSON healthy',async()=>{
   f.setHealth({ok:true});const r=await f.run(['doctor','omlx']);assert.notEqual(r.code,0);assert.doesNotMatch(r.stdout,/health:up/);
 });
 await t.test('malformed oMLX pid and engine metadata reject before client start',async()=>{
   f.setHealth({status:'healthy',pid:0,default_model:MODEL,engine_pool:false});
   failed(await f.launch());
 });
 await t.test('service identity changing around catalog prevents dispatch',async()=>{
   f.setHealth({status:'healthy',pid:process.pid,default_model:MODEL,engine_pool:{model_count:1}});
   f.catalog(send=>{send(200,{data:[{id:MODEL,max_model_len:8192}]});f.setHealth({status:'healthy',pid:process.pid+1,default_model:MODEL,engine_pool:{model_count:1}});});
   failed(await f.launch());
 });
 await t.test('matching healthy service and exact selected catalog still launch',async()=>{
   f.setHealth({status:'healthy',pid:process.pid,default_model:MODEL,engine_pool:{model_count:1}});
   f.setCatalog({data:[{id:MODEL,max_model_len:8192}]});
   const r=await f.launch();assert.equal(r.code,0,r.stderr);assert.match(r.stdout,/CLAUDE\|fixture-omlx-model\|8192\|/);
 });
 await t.test('disabled selected model cannot be launched',async()=>{
   f.setCatalog({data:[{id:MODEL,max_model_len:8192,disabled:true}]});
   failed(await f.launch());
 });
 await t.test('duplicate valid catalog bounds use one tightest limit for direct and local metadata',async()=>{
   f.setCatalog({data:[{id:MODEL,max_model_len:16384},{id:MODEL,max_model_len:4096}]});
   const r=await f.launch();assert.equal(r.code,0,r.stderr);assert.match(r.stdout,/CLAUDE\|fixture-omlx-model\|4096\|/);
   const rows=await f.run(['models','--local-json']);assert.equal(rows.code,0,rows.stderr);
   assert.equal(JSON.parse(rows.stdout).models.find(x=>x.id==='omlx/'+MODEL).context_length,4096);
 });
 await t.test('coercible nonnumeric context is not a one-token limit',async()=>{
   f.setCatalog({data:[{id:MODEL,max_model_len:true}]});
   const r=await f.launch();assert.equal(r.code,0,r.stderr);assert.match(r.stdout,/CLAUDE\|fixture-omlx-model\|unknown\|/);
 });
 await t.test('disabled contradictory duplicate suppresses all live entries for selected ID',async()=>{
   f.setCatalog({data:[{id:MODEL,max_model_len:8192},{id:MODEL,enabled:false}]});
   failed(await f.launch());
 });
});
test('oMLX startup timeout is total elapsed budget, not probe count',async t=>{
 const f=await fixture(t);
 f.health(send=>setTimeout(()=>send(503,{status:'loading',pid:process.pid,default_model:MODEL,engine_pool:{model_count:1}}),500));
 const r=await f.launch({OMLX_START_TIMEOUT_S:'1'});
 failed(r);
 assert.ok(f.calls.length>=1);
 const elapsed=Date.now()-f.calls[0].time;
 assert.ok(elapsed<1900,`1s startup budget ran for ${elapsed}ms after first probe`);
});
test('oMLX unresponsive occupied endpoint is not evidence that auto-start is safe',async t=>{
 const f=await fixture(t);
 f.health(()=>{}); // connected HTTP listener, intentionally never answers
 const marker=path.join(f.dir,'spawned');
 const r=await f.launch({OMLX_START_TIMEOUT_S:'1',OMLX_AUTO_START:'1',OMLX_START_CMD:`printf started > '${marker}'`});
 failed(r);
 assert.equal(fs.existsSync(marker),false,'an occupied but unverified endpoint must not trigger auto-start');
});

async function unusedPort(){
 const listener=require('node:net').createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
 const p=listener.address().port;await new Promise(r=>listener.close(r));return p;
}
function ownedStub(dir,port,{foreign=false,finalLog=false}={}){
 const file=path.join(dir,'owned-stub.js'),pidFile=path.join(dir,'owned-stub.pid');
 fs.writeFileSync(file,`
 const fs=require('node:fs'),http=require('node:http');
 fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
 const server=http.createServer((req,res)=>{
  req.resume();res.setHeader('content-type','application/json');
  if(req.url==='/health')res.end(JSON.stringify({status:'healthy',pid:${foreign?process.pid:'process.pid'},default_model:${JSON.stringify(MODEL)},engine_pool:{model_count:1}}));
  else if(req.url==='/v1/models')res.end(JSON.stringify({data:[{id:${JSON.stringify(MODEL)},max_model_len:8192}]}));
  else res.end('{}');
 });
 process.on('SIGTERM',()=>{
  ${finalLog?"process.stdout.write('2026-12-20 14:32:20,000 - fixture - INFO - Anthropic message: model=owned-final, 10 tokens in 2.0s (5.0 tok/s)\\n');":''}
  server.closeAllConnections();server.close(()=>process.exit(0));
 });
 server.listen(${port},'127.0.0.1');
 `);
 return {file,pidFile};
}
test('oMLX owned server and optional recorder publish only verified session results',async t=>{
 const f=await fixture(t);
 await t.test('a completion-shaped health reply belonging to another process cannot launch Claude',async()=>{
   const port=await unusedPort(),stub=ownedStub(f.dir,port,{foreign:true});
   const r=await f.launch({OMLX_URL:'http://127.0.0.1:'+port,OMLX_START_CMD:`exec '${process.execPath}' '${stub.file}'`,OMLX_AUTO_START:'1',OMLX_START_TIMEOUT_S:'10'});
   failed(r);assert.ok(fs.existsSync(stub.pidFile));
 });
 await t.test('owned producer final shutdown log is imported before session directory is retired',async()=>{
   const port=await unusedPort(),stub=ownedStub(f.dir,port,{finalLog:true}),metrics=path.join(f.dir,'metrics-final');
   const r=await f.launch({OMLX_URL:'http://127.0.0.1:'+port,OMLX_START_CMD:`exec '${process.execPath}' '${stub.file}'`,OMLX_AUTO_START:'1',
     OMLX_START_TIMEOUT_S:'10',OMLX_METRICS:'1',OMLX_METRICS_NO_HARDWARE:'1',OMLX_METRICS_DIR:metrics});
   assert.equal(r.code,0,r.stderr);assert.equal(launched(r),true);
   const ledger=path.join(metrics,'requests.jsonl');
   assert.ok(fs.existsSync(ledger),'last producer log was lost when recorder stopped');
   const rows=fs.readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);
   assert.equal(rows.filter(x=>x.model==='owned-final').length,1);
 });
 await t.test('explicit auto-start disable also applies to configured start command',async()=>{
   const port=await unusedPort(),marker=path.join(f.dir,'disabled-start');
   failed(await f.launch({OMLX_URL:'http://127.0.0.1:'+port,OMLX_START_CMD:`printf started > '${marker}'`,OMLX_AUTO_START:'0',OMLX_START_TIMEOUT_S:'1'}));
   assert.equal(fs.existsSync(marker),false);
 });
 await t.test('LaunchAgent explicit equals-port mismatch does not execute its argv',async()=>{
   const port=await unusedPort(),other=await unusedPort(),bin=path.join(f.dir,'mock-bin'),marker=path.join(f.dir,'plist-executed'),plist=path.join(f.dir,'fake.plist');
   fs.mkdirSync(bin,{recursive:true});fs.writeFileSync(path.join(bin,'plutil'),'#!/bin/sh\nfor last do :; done\ncat "$last"\n',{mode:0o700});
   const executable=path.join(f.dir,'plist-stub');fs.writeFileSync(executable,`#!/bin/sh\nprintf started > '${marker}'\n`,{mode:0o700});
   fs.writeFileSync(plist,JSON.stringify({ProgramArguments:[executable,'--port='+other]}));
   failed(await f.launch({OMLX_URL:'http://127.0.0.1:'+port,OMLX_PLIST:plist,OMLX_AUTO_START:'1',OMLX_START_TIMEOUT_S:'1',PATH:bin+':'+process.env.PATH}));
   assert.equal(fs.existsSync(marker),false);
 });
});

test('oMLX session-owned endpoint is not silently reused by an unrelated live session',async t=>{
 const f=await fixture(t),port=await unusedPort(),stub=ownedStub(f.dir,port);
 const entered=path.join(f.dir,'owner-entered'),release=path.join(f.dir,'owner-release'),blocker=path.join(f.dir,'owner-claude');
 fs.writeFileSync(blocker,`#!/bin/sh\n: > '${entered}'\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\nprintf 'owner finished\\n'\n`,{mode:0o700});
 const env={OMLX_URL:'http://127.0.0.1:'+port,OMLX_START_CMD:`exec '${process.execPath}' '${stub.file}'`,OMLX_AUTO_START:'1',OMLX_START_TIMEOUT_S:'10'};
 const owner=f.launch({...env,CLAUDE_BIN:blocker});
 try{
   const end=Date.now()+8000;
   while(!fs.existsSync(entered)){assert.ok(Date.now()<end,'owner did not open Claude');await pause(40);}
   const second=await f.launch(env);
   failed(second);
   assert.match(second.stderr,/session-owned|another crouter session|ownership/);
 }finally{
   fs.writeFileSync(release,'');const r=await owner;assert.equal(r.code,0,r.stderr);
 }
 // A completed owner must retire the reservation so a later session can
 // independently start a fresh engine at the same endpoint.
 const fresh=await f.launch(env);assert.equal(fresh.code,0,fresh.stderr);assert.equal(launched(fresh),true);
});

test('unified gateway refuses a private oMLX reservation before inference dispatch',async t=>{
 const f=await fixture(t),runtime=path.join(f.dir,'omlx-runtime');fs.mkdirSync(runtime,{mode:0o700});
 const marker=path.join(runtime,'port-'+f.origin.split(':').at(-1));fs.mkdirSync(marker,{mode:0o700});
 const routes=path.join(f.dir,'routes.json');
 fs.writeFileSync(routes,JSON.stringify([{prefix:'omlx',models:[MODEL],candidates:[{url:f.origin,auth:{type:'none',token:'omlx'}}]}]),{mode:0o600});
 const child=spawn(process.execPath,[path.join(ROOT,'bin/gateway')],{env:{
   PATH:process.env.PATH,HOME:f.dir,CROUTER_ROUTES_FILE:routes,CROUTER_GATEWAY_PORT:'0',CROUTER_GATEWAY_TOKEN:'fixture-local',
   CROUTER_OMLX_OWNER_ROOT:runtime,
 },stdio:['ignore','pipe','pipe']});
 t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exit=once(child,'exit');child.kill('SIGTERM');await exit;}});
 let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
 const end=Date.now()+6000;
 while(!/CROUTER_GATEWAY_LISTENING_PORT=\d+/.test(stdout)){
   assert.ok(child.exitCode===null&&Date.now()<end,'gateway fixture failed to listen: '+stderr);await pause(20);
 }
 const port=Number(stdout.match(/CROUTER_GATEWAY_LISTENING_PORT=(\d+)/)[1]);
 const request=()=>new Promise((resolve,reject)=>{
   const body=JSON.stringify({model:'omlx/'+MODEL,messages:[{role:'user',content:'fixture'}],max_tokens:16});
   const req=http.request({host:'127.0.0.1',port,path:'/v1/messages',method:'POST',headers:{
     'x-api-key':'fixture-local','content-type':'application/json','content-length':Buffer.byteLength(body),
   }},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
   req.on('error',reject);req.end(body);
 });
 const before=f.calls.length;
 assert.equal(await request(),503);
 assert.equal(f.calls.length,before);
 fs.rmdirSync(marker);
 // The fixture has no fake inference handler for this test; its 404 proves
 // the same persistent external route resumed ordinary passthrough.
 assert.equal(await request(),404);
 assert.equal(f.calls.length,before+1);
 // A retry must recheck too: the endpoint can become privately reserved
 // while a transient response is being discarded.
 f.messages(send=>{fs.mkdirSync(marker,{mode:0o700});send(503,{error:'fixture reload'});});
 assert.equal(await request(),503);
 assert.equal(f.calls.length,before+2);
});
