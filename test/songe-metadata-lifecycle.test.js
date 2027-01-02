'use strict';
// Real synthetic HTTP endpoints and private process receipts. No installed
// Songe, model files, user data or non-loopback connections.
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),net=require('node:net');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events'),{execFile,execFileSync,spawn}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const {inspect}=require('../lib/songe-metadata.js');
const session=require('../lib/session-process.js');
const model='fixture/learner',alias='fixture/public-alias';
const service={schema:1,service_running:true,service_version:'fixture-decode-sentinel',installation_id:'fixture-installation'};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function reply(req,res){
 res.setHeader('connection','close');
 if(req.url==='/api/state?service=1')return res.end(JSON.stringify(service));
 if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:alias,root:model,context_length:262144}]}));
 if(req.url==='/api/state?view=cycle')return res.end(JSON.stringify({models:[{id:alias,version:null}]}));
 res.statusCode=404;res.end('{}');
}
async function serverFor(t,handler=reply,host='127.0.0.1'){
 const server=http.createServer(handler);server.listen(0,host);await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 return {server,url:'http://127.0.0.1:'+server.address().port};
}
function options(f,extra){return {url:f.url,requested:model,preferred:alias,ceiling:131072,...extra};}
test('a metadata decode crossing the original five-second per-read deadline cannot return Songe readiness',{timeout:15000},async t=>{
 const f=await serverFor(t),parse=JSON.parse;let reached=false;
 try{
  JSON.parse=(source,...args)=>{if(String(source).includes('fixture-decode-sentinel')&&!reached){reached=true;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5100);}return parse(source,...args);};
  await assert.rejects(inspect(options(f)),/deadline|timeout|cancel/i,'late service metadata completed the startup snapshot');
  assert.equal(reached,true,'the fixture never reached actual metadata decoding');
 }finally{JSON.parse=parse;}
});
test('aborting a held Songe metadata read reaps its own socket instead of waiting for later readiness',{timeout:9000},async t=>{
 let entered,closed;
 const seen=new Promise(r=>entered=r),gone=new Promise(r=>closed=r);
 const f=await serverFor(t,(req,res)=>{if(req.url==='/api/state?service=1'){res.once('close',closed);entered();return;}reply(req,res);});
 const caller=new AbortController(),started=inspect(options(f,{signal:caller.signal}));
 const outcome=started.then(()=>({resolved:true}),e=>({error:e}));
 await seen;caller.abort();
 const observed=await Promise.race([outcome,sleep(1000).then(()=>null)]);
 assert.ok(observed?.error,'cancelled metadata read did not settle on caller cancellation');
 assert.match(observed.error.message,/cancel|timeout/i);
 assert.equal(await Promise.race([gone.then(()=>true),sleep(1000).then(()=>false)]),true,'caller cancellation left its actual HTTP socket open');
 assert.equal(f.server.listening,true,'metadata cancellation stopped the external service');
});
test('valid same-user Songe snapshots seal exact port, process, learner and clamped context across original alias checks',{timeout:8000},async t=>{
 const f=await serverFor(t),first=await inspect(options(f));
 assert.equal(first.schema,1);assert.equal(first.url,f.url);assert.equal(first.model,model);
 assert.equal(first.upstreamModel,alias);assert.equal(first.context,131072);assert.equal(first.process.pid,process.pid);
 assert.equal(first.installationId,service.installation_id);
 const second=await inspect(options(f,{expected:first,ceiling:65536}));assert.deepEqual(second.process,first.process);assert.equal(second.context,65536);
 assert.ok(Object.isFrozen(first)&&Object.isFrozen(first.process));
 await assert.rejects(inspect(options(f,{expected:{...first,process:{...first.process,stamp:'other-process-generation'}}})),/identity changed/);
});
test('stock system lsof still discovers a real Songe endpoint when PATH provides only ps',{timeout:10000},async t=>{
 const f=await serverFor(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-songe-stock-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const ps=execFileSync('sh',['-c','command -v ps'],{encoding:'utf8'}).trim();fs.symlinkSync(ps,path.join(dir,'ps'));
 const helper=path.resolve(__dirname,'../lib/songe-metadata.js');
 const value=await new Promise((resolve,reject)=>execFile(process.execPath,[helper,'inspect',f.url,model,alias,'131072',''],{env:{PATH:dir,HOME:dir,LANG:'C'},timeout:9000},(error,stdout,stderr)=>error?reject(Error(stderr||error.message)):resolve(JSON.parse(stdout))));
 assert.equal(value.process.pid,process.pid);assert.equal(value.upstreamModel,alias);
});
for(const host of ['0.0.0.0','::'])test('legal '+host+' Songe listener is verified on its actual accepted IPv4 loopback connection',{timeout:8000},async t=>{
 if(host==='::'){
  const probe=net.createServer();try{await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(0,'::',resolve);});}
  catch(error){if(['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code)){t.skip('IPv6 unavailable');return;}throw error;}
  await new Promise(r=>probe.close(r));
 }
 const f=await serverFor(t,reply,host),value=await inspect(options(f));
 assert.equal(value.process.pid,process.pid);assert.equal(value.upstreamModel,alias);
});
test('a late listener transcript cannot authorize a service candidate after the outer deadline',{timeout:5000},async()=>{
 const {discoverListener}=require('../lib/local-endpoint.js');let identified=false;
 await assert.rejects(discoverListener(9000,{expiresAt:performance.now()+35,lookup:async()=>{await sleep(70);return 'p321\nu501\n';},uid:501,
  identify:async()=>{identified=true;return {pid:321,state:'S',stamp:'fixture'};}}),/cancel|timed out/i);
 assert.equal(identified,false,'late lsof output still authorized a process lookup');
});

test('cancelling the bounded serve-only binding parser reaps its exact TERM-resistant read-only process',{timeout:12000},async t=>{
 const f=await serverFor(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-songe-binding-cancel-')),helper=path.join(dir,'fixture-python'),marker=path.join(dir,'checker.json');
 const ps=execFileSync('sh',['-c','command -v ps'],{encoding:'utf8'}).trim();
 fs.writeFileSync(helper,`#!${process.execPath}\nconst fs=require('node:fs'),{execFileSync}=require('node:child_process');process.on('SIGTERM',()=>{});const stamp=execFileSync(${JSON.stringify(ps)},['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();const publish=input=>{fs.writeFileSync(${JSON.stringify(marker)}+'.tmp',JSON.stringify({pid:process.pid,stamp,input}));fs.renameSync(${JSON.stringify(marker)}+'.tmp',${JSON.stringify(marker)});};publish(null);let data='';process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>publish(JSON.parse(data)));setInterval(()=>{},1000);\n`,{mode:0o700});
 const modulePath=path.resolve(__dirname,'../lib/songe-metadata.js'),opts=options(f,{binding:{python:helper,config:path.join(dir,'fixture.toml'),upstream:f.url}});
 const runner=spawn(process.execPath,['-e',`const c=new AbortController();process.on('SIGTERM',()=>c.abort());require(${JSON.stringify(modulePath)}).inspect({...JSON.parse(process.argv[1]),signal:c.signal}).then(()=>process.exitCode=0,e=>{console.error(e.message);process.exitCode=1;});`,JSON.stringify(opts)],{stdio:['ignore','ignore','pipe']});
 let result=null,stderr='';runner.stderr.on('data',chunk=>stderr+=chunk);const done=new Promise(resolve=>runner.once('close',(code,signal)=>{result={code,signal};resolve(result);}));
 const exact=()=>fs.existsSync(marker)?JSON.parse(fs.readFileSync(marker,'utf8')):null;
 t.after(async()=>{
  const r=exact();if(r&&session.sameBirth(r,session.identity(r.pid)))try{process.kill(r.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
  if(!result){runner.kill('SIGTERM');if(!await Promise.race([done.then(()=>true),sleep(1500).then(()=>false)])){runner.kill('SIGKILL');await done;}}
  fs.rmSync(dir,{recursive:true,force:true});
 });
 const deadline=performance.now()+6500;while(!exact()?.input){assert.ok(!result&&performance.now()<deadline,'read-only binding parser did not consume its input: '+stderr);await sleep(10);}
 const child=exact();assert.deepEqual(child.input,{models:[{id:alias,version:null}]});assert.ok(session.sameBirth(child,session.identity(child.pid)));
 runner.kill('SIGTERM');
 const outcome=await Promise.race([done,sleep(1400).then(()=>null)]);
 assert.ok(outcome&&outcome.code!==0&&outcome.signal===null,'cancelled binding parser did not cooperate with caller cancellation');
 assert.equal(session.sameBirth(child,session.identity(child.pid)),false,'binding cancellation settled before exact inspector child was reaped');
 assert.equal(f.server.listening,true);
});
