'use strict';

// Real private registry, gate and loopback TCP sockets; every process and
// payload is a synthetic fixture, never a model or user's native service.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const net=require('node:net'),http=require('node:http');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {identity,alive,sameBirth}=require('../lib/session-process.js');
const {writeRecord}=require('../lib/splash-registry.js');
const {createProbe}=require('./wait-gate-probe.js');
const gate=path.resolve(__dirname,'../lib/splash-session.js');
const runtime=path.resolve(__dirname,'../lib/splash-runtime.js');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(pred,message,timeout=5000){
  const deadline=Date.now()+timeout;while(!pred()){assert.ok(Date.now()<deadline,message);await pause(10);}
}
async function unusedPort(){const server=net.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}
function child(args,env){
  const p=spawn(process.execPath,args,{env,stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);
  p.doneResult=new Promise(resolve=>p.once('close',(code,signal)=>resolve({code,signal,out,err})));
  p.errors=()=>err;return p;
}
function live(record){const found=identity(record.pid);return alive(found)&&sameBirth(record,found);}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
async function fixture(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-splash-endpoint-')));
  const target=path.join(dir,'target'),draft=path.join(dir,'draft'),state=path.join(dir,'state');
  fs.mkdirSync(target);fs.mkdirSync(draft);fs.mkdirSync(path.join(dir,'home'));
  const model='hauhau/qwen3.6-35b-a3b',kind='qwen36',port=await unusedPort(),url='http://127.0.0.1:'+port;
  const native=path.join(dir,'native.js'),binary=path.join(dir,'native.sh'),calls=path.join(dir,'native-requests');
  const closeListener=path.join(dir,'close-listener'),closedListener=path.join(dir,'listener-closed'),restoreListener=path.join(dir,'restore-listener'),restoredListener=path.join(dir,'listener-restored');
  fs.writeFileSync(native,`const fs=require('node:fs'),http=require('node:http');
const args=process.argv.slice(2),arg=k=>args[args.indexOf(k)+1];
const model=arg('--model'),target=arg('--model-dir'),port=Number(arg('--port')),instance='synthetic-'+process.pid;
const server=http.createServer((req,res)=>{
  if(req.url==='/status'){res.setHeader('content-type','application/json');res.end(JSON.stringify({ready:true,instance:{id:instance,pid:process.pid,model},maximum_context_tokens:131072,memory_plan:{model:{model_name:target}}}));return;}
  if(req.url==='/v1/models'){res.end(JSON.stringify({data:[{id:model}]}));return;}
  if(req.url==='/reject'){req.on('error',()=>{});res.writeHead(413,{'connection':'keep-alive','x-native':'early'});res.end('native declined incomplete upload');return;}
  let body='';req.on('data',chunk=>body+=chunk);req.on('error',()=>{});req.on('end',()=>{
    fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({route:req.url,body})+'\\n');
    if(req.url==='/hold'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: message_start\\ndata: {}\\n\\n');return;}
    res.writeHead(207,{'x-native':'owned'});res.end(body);
  });
});server.listen(port,'127.0.0.1');
let closing=false,closed=false;setInterval(()=>{
 if(!closing&&fs.existsSync(${JSON.stringify(closeListener)})){closing=true;server.closeAllConnections();server.close(()=>{closed=true;fs.writeFileSync(${JSON.stringify(closedListener)},'closed');});}
 if(closed&&fs.existsSync(${JSON.stringify(restoreListener)})){closed=false;fs.rmSync(${JSON.stringify(closeListener)},{force:true});fs.rmSync(${JSON.stringify(restoreListener)},{force:true});server.listen(port,'127.0.0.1',()=>{closing=false;fs.writeFileSync(${JSON.stringify(restoredListener)},'restored');});}
},10);
process.on('SIGTERM',()=>{server.closeAllConnections();process.exit(0);});`);
  fs.writeFileSync(binary,`#!/bin/sh\n[ "$1" = serve ] || exit 2\nshift\nexec ${quote(process.execPath)} ${quote(native)} "$@"\n`,{mode:0o700});
  const env={PATH:process.env.PATH,HOME:path.join(dir,'home'),TMPDIR:dir,LANG:'C.UTF-8'};
  const args=[kind,state,model,target,draft,String(port),'131072',String(process.pid),binary,'5'];
  const gates=[],foreignServers=[],clients=new Set(),extra=[];
  const file=path.join(state,kind,'server.json');
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  const runtimeCall=(op,...rest)=>child([runtime,op,...rest],env).doneResult;
  function request(endpoint,body='fixture-private',route='/v1/messages',id,{agent,partial=false}={}){
    const out={status:null,text:'',ended:false,closed:false};
    out.result=new Promise((resolve,reject)=>{
      const req=http.request(endpoint+route,{method:'POST',agent,headers:{'content-type':'text/plain',...(partial?{'content-length':1000}:{}),...(id?{'x-crouter-fixture-id':id}:{})}},res=>{
        out.status=res.statusCode;out.headers=res.headers;res.setEncoding('utf8');res.on('data',c=>out.text+=c);
        res.once('end',()=>{out.ended=true;resolve(out);});res.once('close',()=>out.closed=true);res.on('error',reject);
      });out.req=req;clients.add(req);req.on('error',reject);req.once('socket',socket=>out.socket=socket);req.once('close',()=>{clients.delete(req);out.closed=true;});if(partial){req.flushHeaders();req.write(body);}else req.end(body);
    });out.result.catch(()=>{});return out;
  }
  async function start(){
    const session=path.join(dir,'session-'+gates.length);fs.mkdirSync(session,{mode:0o700});
    const probe=createProbe(path.join(dir,'probe-'+gates.length));
    const proc=child([...probe.args,gate,'serve',session,...args],{...env,CROUTER_TEST_GATE_PROBE:probe.env.CROUTER_TEST_GATE_PROBE});
    const row={session,probe,proc};gates.push(row);
    const registered=await child([gate,'register',session,'gate',String(proc.pid),String(process.pid)],env).doneResult;
    assert.equal(registered.code,0,registered.err);
    await until(()=>fs.existsSync(path.join(session,'frontend.json')),'gate did not publish frontend',10000);
    row.frontend=JSON.parse(fs.readFileSync(path.join(session,'frontend.json'),'utf8'));
    row.claim=JSON.parse(fs.readFileSync(path.join(session,'lease.json'),'utf8'));
    // Wait for the actual native-ready lease, then require a successful
    // request. A frontend marker alone is not authority to dispatch.
    await until(()=>{try{return read().leases.some(l=>l.token===row.claim.token);}catch{return false;}},'owned gate lease never committed',10000);
    assert.equal((await request(row.frontend.url,'warm').result).status,207);
    return row;
  }
  async function foreign(record){
    const hits=[];
    const server=http.createServer((req,res)=>{
      let body='';req.on('data',c=>body+=c);req.on('end',()=>{
        hits.push({route:req.url,body});
        res.setHeader('content-type','application/json');
        if(req.url==='/status')res.end(JSON.stringify({ready:true,instance:{id:record.instance,pid:record.process.pid,model},maximum_context_tokens:131072,memory_plan:{model:{model_name:target}}}));
        else if(req.url==='/v1/models')res.end(JSON.stringify({data:[{id:model}]}));
        else{res.statusCode=202;res.end(JSON.stringify({unrelated:true,body}));}
      });
    });
    foreignServers.push(server);server.listen(port,'127.0.0.1');await once(server,'listening');return {hits,server};
  }
  async function killNative(record){
    if(live(record.process))process.kill(record.process.pid,'SIGTERM');
    await until(()=>!live(record.process),'owned fixture native did not exit');
  }
  async function detachListener(){
    fs.writeFileSync(closeListener,'1');await until(()=>fs.existsSync(closedListener),'fixture did not release its listener');
  }
  async function restoreNative(){fs.writeFileSync(restoreListener,'1');await until(()=>fs.existsSync(restoredListener),'fixture native listener did not restore');}
  t.after(async()=>{
    for(const client of clients)client.destroy();
    for(const server of foreignServers){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    let record;try{record=read();}catch{}
    if(record?.process&&live(record.process))await killNative(record);
    for(const row of gates){
      if(row.proc.exitCode===null&&row.proc.signalCode===null)row.proc.kill('SIGTERM');
      await row.proc.doneResult;
      if(row.claim)await runtimeCall('release',kind,state,row.claim.token);
    }
    for(const token of extra)await runtimeCall('release',kind,state,token);
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return {dir,kind,state,model,port,url,file,read,args,start,request,foreign,killNative,detachListener,restoreNative,extra,runtimeCall,env,calls,target,draft,binary};
}

test('an exited Splash native cannot authorize a replacement listener for an existing gate',{timeout:20000},async(t)=>{
  const f=await fixture(t),row=await f.start(),record=f.read();
  await f.killNative(record);const foreign=await f.foreign(record);
  const result=await f.request(row.frontend.url,'fixture-private-dead').result;
  assert.equal(result.status,503,'an old lease must reject a recycled native port');
  assert.deepEqual(foreign.hits,[],'no HTTP bytes may reach the unrelated listener');
  assert.equal(foreign.server.listening,true);
});
test('revoking one shared lease invalidates only that gate, including its committed SSE',{timeout:25000},async(t)=>{
  const f=await fixture(t),a=await f.start(),b=await f.start();
  assert.equal(f.read().leases.length,2);
  const held=f.request(a.frontend.url,'fixture-private-active','/hold');
  await until(()=>held.text.includes('message_start'),'native SSE did not reach the first gate');
  const released=await f.runtimeCall('release',f.kind,f.state,a.claim.token);
  assert.equal(released.code,0,released.err);assert.equal(f.read().leases.length,1);
  // No further request for the revoked gate: its periodic receipt monitor
  // must revoke the already committed stream independently of admission.
  await until(()=>held.closed,'revoked lease left its active native stream open');
  assert.equal(held.ended,false);
  const rejected=await f.request(a.frontend.url,'fixture-private-revoked').result;
  assert.equal(rejected.status,503,'a live gate cannot forward after its exact lease was revoked');
  assert.equal((await f.request(b.frontend.url,'sibling').result).status,207);
});
test('a validly sealed but different runtime instance cannot authorize an existing gate',{timeout:20000},async(t)=>{
  const f=await fixture(t),row=await f.start(),original=f.read();
  try{
    writeRecord(f.file,{...original,instance:'different-synthetic-instance'});
    const rejected=await f.request(row.frontend.url,'fixture-private-identity-change').result;
    assert.equal(rejected.status,503);
    assert.doesNotMatch(fs.readFileSync(f.calls,'utf8'),/fixture-private-identity-change/);
  }finally{writeRecord(f.file,original);}
});
test('a foreign listener cannot mint another lease even when it claims the live native PID and instance',{timeout:25000},async(t)=>{
  const f=await fixture(t),row=await f.start(),record=f.read();
  await f.detachListener();assert.equal(live(record.process),true);
  const foreign=await f.foreign(record),before=fs.readFileSync(f.file,'utf8');
  const result=await f.runtimeCall('acquire',...f.args);
  if(result.code===0)f.extra.push(JSON.parse(result.out).lease);
  assert.notEqual(result.code,0,'HTTP-reported identity is not kernel socket ownership');
  assert.deepEqual(foreign.hits,[],'identity probes must not send HTTP to an unowned socket');
  assert.equal(fs.readFileSync(f.file,'utf8'),before);assert.equal(live(record.process),true);
  const rejected=await f.request(row.frontend.url,'fixture-private-wrong-peer').result;
  assert.equal(rejected.status,503);assert.deepEqual(foreign.hits,[]);
  // The missing peer is not permission to dispatch, but it is also not
  // permanent authority to revoke a still-valid lease. A restored exact
  // listener can serve the same gate after a fresh proof.
  foreign.server.closeAllConnections();await new Promise(resolve=>foreign.server.close(resolve));await f.restoreNative();
  assert.equal((await f.request(row.frontend.url,'restored-native').result).status,207);
});
test('replacement between admission and HTTP write must not reconnect a verified request to the new listener',{timeout:25000},async(t)=>{
  const f=await fixture(t),row=await f.start(),record=f.read();
  row.probe.set('hold-admission','midflight');
  const waiting=f.request(row.frontend.url,'fixture-private-midflight','/v1/messages','midflight');
  await until(()=>row.probe.has('held-admission'),'native admission did not hit the controlled barrier');
  let foreign;
  try{await f.killNative(record);foreign=await f.foreign(record);}
  finally{row.probe.set('released-admission');}
  await until(()=>waiting.ended||waiting.closed,'stale admission did not terminate');
  assert.notEqual(waiting.status,202,'native admission used a fresh unverified connection');
  assert.deepEqual(foreign.hits,[],'replacement received a request after old native exit');
});


test('verified one-shot native sockets preserve normal downstream keep-alive and early-response semantics',{timeout:25000},async(t)=>{
  const f=await fixture(t),row=await f.start(),agent=new http.Agent({keepAlive:true,maxSockets:1});
  t.after(()=>agent.destroy());
  const a=await f.request(row.frontend.url,'fixture-one','/v1/messages','one',{agent}).result;
  const b=await f.request(row.frontend.url,'fixture-two','/v1/messages','two',{agent}).result;
  assert.equal(a.status,207);assert.equal(b.status,207);assert.equal(a.headers['x-native'],'owned');
  assert.equal(a.text,'fixture-one');assert.equal(b.text,'fixture-two');
  assert.equal(a.socket,b.socket,'downstream client connection should remain reusable');
  const partial=f.request(row.frontend.url,'fixture-partial','/reject','partial',{agent,partial:true});
  const rejected=await partial.result;
  assert.equal(rejected.status,413);assert.equal(rejected.headers['x-native'],'early');
  assert.equal(rejected.text,'native declined incomplete upload');assert.equal(rejected.headers.connection,'close');
  await until(()=>partial.closed,'incomplete downstream upload did not close');
  assert.equal((await f.request(row.frontend.url,'after-rejection').result).status,207);
});
test('synchronous direct native handoff verifies the durable receipt without changing its URL',{timeout:20000},async(t)=>{
  const f=await fixture(t),acquired=await f.runtimeCall('acquire',...f.args);
  assert.equal(acquired.code,0,acquired.err);const receipt=JSON.parse(acquired.out),original=f.read();
  f.extra.push(receipt.lease);assert.equal(receipt.url,f.url);
  const file=path.join(f.dir,'result.json');fs.writeFileSync(file,acquired.out,{mode:0o600});
  const verify=()=>child([path.resolve(__dirname,'../lib/splash-lease.js'),'verify-result',file,receipt.lease,
    f.kind,f.state,f.model,String(f.port),'131072',String(process.pid),f.target,f.draft,f.binary,''],f.env).doneResult;
  const valid=await verify();assert.equal(valid.code,0,valid.err);assert.equal(valid.out,'131072');
  try{
    writeRecord(f.file,{...original,instance:'not-the-acquired-instance'});
    assert.notEqual((await verify()).code,0,'synchronous handoff trusted stale receipt');
  }finally{writeRecord(f.file,original);}
});
