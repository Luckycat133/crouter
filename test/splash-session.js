#!/usr/bin/env node
'use strict';
// Shared native wait gate against a synthetic Splash acquisition helper.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn, execFileSync} = require('node:child_process');
const source = path.resolve(__dirname,'../lib');
const {createProbe}=require('./wait-gate-probe.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-splash-session-')));
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const children = new Set(), clients = new Set();
let upstream,sequence=0;
function child(args,env=process.env){const proc=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe'],env});children.add(proc);let out='',err='',done=false;
  proc.stdout.on('data',chunk=>out+=chunk);proc.stderr.on('data',chunk=>err+=chunk);proc.on('error',error=>err+=error.message);
  proc.exit=new Promise(resolve=>proc.once('close',(code,signal)=>{children.delete(proc);done=true;resolve({code,signal,out,err});}));proc.done=()=>done;proc.errors=()=>err;return proc;}
async function until(predicate,message,timeout=10000){const end=Date.now()+timeout;while(!predicate()){assert.ok(Date.now()<end,message);await pause(10);}}
async function exited(proc,detail){await until(proc.done,`${detail}: ${proc.errors()}`,18000);return proc.exit;}
async function run(args){return exited(child(args),'fixture command did not exit');}
function stamp(pid){return execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();}
function request(url,body='body-sentinel',route='/v1/messages',id){
  const result={sent:false,closed:false};
  result.response=new Promise((resolve,reject)=>{
    const req=http.request(url+route,{method:'POST',headers:{'content-type':'application/json',...(id?{'x-crouter-fixture-id':id}:{})}},res=>{
      let data='';res.on('data',chunk=>data+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:data}));res.on('error',reject);
    });result.req=req;clients.add(req);req.once('finish',()=>result.sent=true);req.once('close',()=>{clients.delete(req);result.closed=true;});req.on('error',reject);req.end(body);
  });result.response.catch(()=>{});return result;
}
async function start({context=262144,cap=262144,kind='qwen36',fail=false,warm=false,early=false,cancelledBefore=false,invalidResult=false}={}){
  const dir=path.join(tmp,'case-'+ ++sequence),lib=path.join(dir,'lib'),session=path.join(dir,'session');
  fs.mkdirSync(lib,{recursive:true});fs.mkdirSync(session);
  for(const name of ['splash-session.js','session-process.js','proxy-common.js','http-proxy-utils.js','proxy-lifecycle.js','proxy-sse.js','wait-gate-transport.js','local-runtime-registry.js','splash-registry.js','splash-endpoint.js','splash-lease.js','local-endpoint.js','registry-snapshot.js','local-runtime-endpoint.js','local-runtime-plan.js','local-runtime-lease.js','legacy-local-runtime.js','process-inspection.js'])fs.copyFileSync(path.join(source,name),path.join(lib,name));
  const gate=path.join(lib,'splash-session.js');
  const released=path.join(dir,'released'),started=path.join(dir,'acquire-started'),allow=path.join(dir,'allow-acquire'),committed=path.join(dir,'committed'),acquireParent=path.join(dir,'acquire-parent'),state=path.join(dir,'state');
  fs.writeFileSync(path.join(lib,'splash-runtime.js'),`
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {writeRecord}=require('./splash-registry.js'),{makeLeaseBinding}=require('./splash-lease.js');
const args=process.argv.slice(2),token=args.includes('--lease-token')?args[args.indexOf('--lease-token')+1]:'owned-test-lease',committed=${JSON.stringify(committed)};
const file=path.join(args[2],args[1],'server.json');
if(args[0]==='release'){if(fs.existsSync(committed)&&fs.readFileSync(committed,'utf8')===args[3]){fs.appendFileSync(${JSON.stringify(released)},args[3]+'\\n');fs.rmSync(committed);fs.rmSync(file,{force:true});}process.exit(0);}
const stamp=pid=>execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
const complete=()=>{clearInterval(timer);${fail?"console.error('fixture startup failure');process.exitCode=1;":`
  fs.writeFileSync(committed,token);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const owner={pid:Number(args[8]),stamp:stamp(args[8])};
  const native={pid:${process.pid},stamp:stamp(${process.pid})};
  const record={schema:1,model:args[3],target:fs.realpathSync(args[4]),draft:fs.realpathSync(args[5]),port:Number(args[6]),binary:args[9],process:native,instance:'fixture-native-'+native.pid,phase:'ready',leases:[{token,session:owner}]};
  writeRecord(file,record);
  ${invalidResult?"process.stdout.write('{\"lease\":');":`process.stdout.write(JSON.stringify({lease:token,context:${context},model:args[3],url:'http://127.0.0.1:'+args[6],binding:makeLeaseBinding(args[1],fs.realpathSync(args[2]),record,token,owner)}));`}`}};
const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(allow)}))complete();},10);
process.on('SIGTERM',()=>{clearInterval(timer);process.exit(1);});fs.writeFileSync(${JSON.stringify(started)},String(process.pid));fs.writeFileSync(${JSON.stringify(acquireParent)},args[8]);
if(fs.existsSync(${JSON.stringify(allow)}))complete();
`);
  const target=path.join(dir,'target'),draft=path.join(dir,'draft');fs.mkdirSync(target);fs.mkdirSync(draft);
  if(warm)fs.writeFileSync(allow,'ready');
  if(cancelledBefore)fs.writeFileSync(path.join(session,'cancelled'),'');
  const model=kind==='qwen4'?'splash/qwen4-35b-a3b':'hauhau/qwen3.6-35b-a3b';
  const probe=createProbe(path.join(dir,'probe'));
  const proc=child([...probe.args,gate,'serve',session,kind,state,model,target,draft,String(upstream.address().port),String(cap),String(process.pid),'fake-splash','10'],probe.env);
  if(cancelledBefore)return {proc,session,started,released};
  fs.writeFileSync(path.join(session,'gate.json.tmp'),JSON.stringify({pid:proc.pid,parent:process.pid,stamp:stamp(proc.pid),parentStamp:stamp(process.pid),role:'gate'}),{mode:0o600});fs.renameSync(path.join(session,'gate.json.tmp'),path.join(session,'gate.json'));
  const file=path.join(session,early?'owner.json':'frontend.json');
  await until(()=>fs.existsSync(file)||proc.done(),'Splash gate neither published nor exited');assert.ok(fs.existsSync(file),proc.errors());
  const frontend=JSON.parse(fs.readFileSync(file));await until(()=>fs.existsSync(started),'acquisition helper did not enter');
  if(!warm&&!early)assert.equal(frontend.loading,true,'withheld acquisition must remain pending');
  return {dir,gate,session,state,kind,proc,probe,frontend,released,started,committed,acquireParent,publish:()=>fs.writeFileSync(allow,'ready')};
}
const claim=item=>JSON.parse(fs.readFileSync(path.join(item.session,'lease.json'),'utf8'));
async function stop(item){const result=await run([item.gate,'stop',item.session]);assert.equal(result.code,0,result.err);assert.equal((await exited(item.proc,'gate must exit')).code,0,item.proc.errors());}
async function claimCases(selected){
  if(!selected||selected==='invalid'){
    const invalid=await start({invalidResult:true});const pending=request(invalid.frontend.url);invalid.publish();
    assert.equal((await pending.response).status,503);assert.equal(fs.existsSync(invalid.committed),true);
    await stop(invalid);
    assert.equal(fs.existsSync(invalid.released),true,'a truncated successful acquisition lost its release token');
    assert.equal(fs.readFileSync(invalid.released,'utf8'),claim(invalid).token+'\n');
    assert.equal(fs.existsSync(invalid.committed),false);
    console.log('ok - truncated lifecycle result releases the exact preallocated native claim');
  }
  if(!selected||selected==='crash'){
    const crashed=await start();crashed.publish();assert.equal((await request(crashed.frontend.url).response).status,202);
    assert.equal(fs.existsSync(crashed.committed),true);const live=await run([crashed.gate,'release-claim',crashed.session,crashed.kind,crashed.state]);
    assert.notEqual(live.code,0);assert.equal(fs.existsSync(crashed.committed),true);
    crashed.proc.kill('SIGKILL');assert.equal((await exited(crashed.proc,'crashed gate')).signal,'SIGKILL');
    const stopped=await run([crashed.gate,'stop',crashed.session]);assert.equal(stopped.code,0,stopped.err);
    const bad=await run([crashed.gate,'release-claim',crashed.session,'qwen4',crashed.state]);assert.notEqual(bad.code,0);
    assert.equal(fs.existsSync(crashed.committed),true);
    for(let i=0;i<2;i++){const released=await run([crashed.gate,'release-claim',crashed.session,crashed.kind,crashed.state]);assert.equal(released.code,0,released.err);}
    assert.equal(fs.readFileSync(crashed.released,'utf8'),claim(crashed).token+'\n');
    assert.equal(fs.existsSync(crashed.committed),false);
    console.log('ok - verified parent recovers a crashed gate claim once; live/foreign claims stay untouched');
  }
  if(!selected||selected==='context'){
    const full=await start({kind:'qwen4',context:1048576,cap:1048576});full.publish();
    assert.equal((await request(full.frontend.url).response).status,202);
    assert.equal(full.frontend.context,1048576);await stop(full);
    console.log('ok - a valid full Qwen4 context survives exact lease publication');
  }
}
(async()=>{
  let seen=[];
  upstream=http.createServer((req,res)=>{let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{
    seen.push({url:req.url,body,headers:req.headers});
    if(req.url==='/stream'){res.writeHead(201,{'content-type':'text/event-stream','x-native':'yes'});res.write('event: content_block_delta\ndata: {"partial_json":"{\\"x\\":"}\n\n');res.end('event: message_stop\ndata: {}\n\n');}
    else {res.writeHead(202,{'x-native':'unchanged'});res.end(body);}
  });});await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  async function dispatchRace(){
    seen=[];const race=await start();
    const first=request(race.frontend.url,'first','/v1/messages','first');
    await until(()=>race.probe.has('received-first'),'first Splash request did not arrive');
    const ids=Array.from({length:8},(_,i)=>'abandon-'+i);
    const dropping=ids.map(id=>request(race.frontend.url,id,'/v1/messages',id));
    const kept=request(race.frontend.url,'kept','/v1/messages','kept');
    await until(()=>[...ids,'kept'].every(id=>race.probe.has('received-'+id)),'Splash requests did not arrive');
    race.probe.set('hold-admission','first');race.publish();
    await until(()=>race.probe.has('held-admission'),'Splash first admission did not reach fixture barrier');
    try{
      for(const pending of dropping)pending.req.destroy();
      await until(()=>dropping.every(p=>p.closed),'cancelled Splash clients did not close');
    }finally{race.probe.set('released-admission');}
    assert.equal((await first.response).status,202);assert.equal((await kept.response).status,202);
    await until(()=>ids.every(id=>race.probe.has('closed-'+id)),'Splash gate did not observe cancellation');
    assert.deepEqual(ids.filter(id=>race.probe.has('native-'+id)),[],'Splash readiness must poll peer cancellation before further native admissions');
    assert.deepEqual(seen.map(row=>row.body).sort(),['first','kept']);await stop(race);
    console.log('ok - Splash acquisition readiness fences cancelled queued clients in the shared admission transport');
  }
  if(process.argv[2]==='dispatch-race'){await dispatchRace();return;}
  if(process.argv[2]){await claimCases(process.argv[2]);return;}
  const cold=await start();const held=request(cold.frontend.url);await until(()=>held.sent,'pending Splash upload did not send');assert.equal(seen.length,0);cold.publish();
  const forwarded=await held.response;assert.equal(forwarded.status,202);assert.equal(forwarded.body,'body-sentinel');assert.equal(forwarded.headers['x-native'],'unchanged');assert.equal(seen.length,1);assert.equal(seen[0].headers.host,'127.0.0.1:'+upstream.address().port);
  const stream=await request(cold.frontend.url,'tool-payload','/stream').response;assert.equal(stream.status,201);assert.match(stream.body,/content_block_delta/);assert.match(stream.body,/message_stop/);assert.equal(stream.headers['x-native'],'yes');
  assert.equal(Number(fs.readFileSync(cold.acquireParent,'utf8')),cold.proc.pid);const coldClaim=claim(cold);await stop(cold);assert.equal(fs.readFileSync(cold.released,'utf8'),coldClaim.token+'\n');assert.equal(upstream.listening,true);
  console.log('ok - frontend while acquisition withheld, single forwarding, native status/headers/SSE and exact lease release');

  seen=[];const cancelled=await start();const pending=request(cancelled.frontend.url,'cancelled-body','/v1/messages','cancelled');await until(()=>pending.sent&&cancelled.probe.has('received-cancelled'),'cancelled Splash upload did not send');pending.req.destroy();await until(()=>pending.closed&&cancelled.probe.has('closed-cancelled'),'cancelled client did not close at the gate');cancelled.publish();
  assert.equal((await request(cancelled.frontend.url,'kept-body').response).status,202);assert.deepEqual(seen.map(row=>row.body),['kept-body']);assert.equal(cancelled.probe.has('native-cancelled'),false);await stop(cancelled);
  console.log('ok - cancelled loading request never reaches native backend');
  await dispatchRace();

  seen=[];const mismatch=await start({context:131072});const rejected=request(mismatch.frontend.url);mismatch.publish();const mismatchResponse=await rejected.response;assert.equal(mismatchResponse.status,503);assert.match(mismatchResponse.body,/131072/);assert.match(mismatchResponse.body,/SPLASH_WAIT_FOR_READY=1 crouter splash --model hauhau\/qwen3.6-35b-a3b/);assert.equal(seen.length,0);await stop(mismatch);
  console.log('ok - reduced automatic context fails closed without truncation or forwarding');

  // The actual production 250ms grace is unchanged. An immediately runnable
  // helper may still be scheduled late on a loaded CI host. Both externally
  // observable outcomes must follow the sealed context contract.
  seen=[];const warm=await start({warm:true,context:131072});const warmResponse=await request(warm.frontend.url).response;
  if(warm.frontend.loading){assert.equal(warm.frontend.context,262144);assert.equal(warmResponse.status,503);assert.equal(seen.length,0);}
  else {assert.equal(warm.frontend.context,131072);assert.equal(warmResponse.status,202);assert.equal(seen.length,1);}
  await stop(warm);console.log('ok - unchanged warm grace selects actual capacity if ready, otherwise preserves provisional capacity and mismatch check');

  seen=[];const failure=await start({fail:true});const failed=request(failure.frontend.url);failure.publish();const failedResponse=await failed.response;
  assert.equal(failedResponse.status,503);assert.match(failedResponse.body,/could not load/);assert.equal(seen.length,0);await stop(failure);assert.equal(fs.existsSync(failure.released),false);assert.ok(fs.existsSync(path.join(failure.session,'startup-failed')));
  console.log('ok - background startup failure returns actionable API error without fallback and preserves diagnostics');

  const interrupted=await start();await stop(interrupted);assert.equal(fs.existsSync(interrupted.released),false);
  const early=await start({early:true});await stop(early);const acquiringPid=Number(fs.readFileSync(early.started,'utf8'));assert.throws(()=>process.kill(acquiringPid,0),{code:'ESRCH'});
  console.log('ok - cancellation while acquisition withheld reaps only the owned helper');

  // Register a held gate child before it can write owner.json. The original
  // parent must be able to stop it without granting authority to another PID.
  const heldDir=path.join(tmp,'held-gate');fs.mkdirSync(heldDir);
  const heldChild=child(['-e','setInterval(()=>{},1000)']);
  assert.equal((await run([cold.gate,'register',heldDir,'gate',String(heldChild.pid),String(process.pid)])).code,0);
  assert.equal(fs.existsSync(path.join(heldDir,'owner.json')),false);const preStop=await run([cold.gate,'stop',heldDir]);assert.equal(preStop.code,0,preStop.err);await exited(heldChild,'registered pre-import child did not exit');
  console.log('ok - registered gate can be stopped before owner/frontend publication');
  const preCancelled=await start({cancelledBefore:true});assert.equal((await exited(preCancelled.proc,'cancelled unregistered gate must exit')).code,0);assert.equal(fs.existsSync(preCancelled.started),false);assert.equal(fs.existsSync(path.join(preCancelled.session,'owner.json')),false);
  console.log('ok - cooperative cancel before import never starts acquisition while original parent is still alive');

  // Even a direct child with the right PID and birth stamp is not an owned
  // gate merely because an owner file says so; its command must match.
  const foreign=path.join(tmp,'foreign');fs.mkdirSync(foreign);const innocent=child(['-e','setInterval(()=>{},1000)']);
  const record={pid:innocent.pid,parent:process.pid,stamp:stamp(innocent.pid),parentStamp:stamp(process.pid),role:'gate'};
  fs.writeFileSync(path.join(foreign,'owner.json'),JSON.stringify(record));
  const refused=await run([cold.gate,'stop',foreign]);assert.notEqual(refused.code,0);assert.match(refused.err,/identity changed/);assert.equal(innocent.done(),false);assert.equal(fs.existsSync(path.join(foreign,'cancelled')),false);
  record.stamp='wrong-start-time';fs.writeFileSync(path.join(foreign,'owner.json'),JSON.stringify(record));const unknown=await run([cold.gate,'stop',foreign]);assert.notEqual(unknown.code,0);assert.match(unknown.err,/cannot be verified/);assert.equal(innocent.done(),false);
  innocent.kill('SIGTERM');await exited(innocent,'fixture unrelated child did not exit');console.log('ok - foreign process or unverifiable birth stamp never signaled');
  await claimCases();
  for(const entry of fs.readdirSync(tmp,{recursive:true}))if(String(entry).endsWith('.log'))assert.ok(!fs.readFileSync(path.join(tmp,entry),'utf8').includes('body-sentinel'));
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  clients.forEach(req=>req.destroy());for(const proc of children)proc.kill('SIGTERM');
  if(upstream){upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));}await Promise.all([...children].map(proc=>proc.exit));fs.rmSync(tmp,{recursive:true,force:true});
});
