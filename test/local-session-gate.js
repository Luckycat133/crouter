#!/usr/bin/env node
'use strict';
// Deterministic worker/gate handshake; no race between fixture load delays and
// Node startup. Every worker, service and client is a local synthetic fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn, execFileSync} = require('node:child_process');
const gate = path.resolve(__dirname, '../lib/splash-session.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-local-gate-'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = new Set(), clients = new Set();
let server, sequence = 0;
const model = 'inkling-2-mini:latest';
const cap = 1048576;
const psStamp = pid => execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
  encoding:'utf8', env:{...process.env, LC_ALL:'C', LANG:'C'},
}).trim();
function child(args) {
  const proc = spawn(process.execPath, args, {stdio:['ignore','pipe','pipe']});
  children.add(proc); let stderr = '', done = false;
  proc.stderr.on('data', chunk => stderr += chunk);
  proc.stdout.resume(); proc.on('error', error => stderr += error.message);
  proc.exit = new Promise(resolve => proc.once('close', (code,signal) => {
    children.delete(proc); done = true; resolve({code,signal});
  }));
  proc.errors = () => stderr;
  proc.done = () => done;
  return proc;
}
async function until(predicate, message, timeout = 5000) {
  const limit = Date.now() + timeout;
  while (!predicate()) { assert.ok(Date.now() < limit, message); await pause(10); }
}
async function exited(proc, detail) { await until(proc.done, `${detail}: ${proc.errors()}`, 18000); return proc.exit; }
async function run(args) { const proc = child(args); return {...await exited(proc, 'fixture command did not exit'), err:proc.errors()}; }
function atomic(file, record) { fs.writeFileSync(file+'.tmp', JSON.stringify(record), {mode:0o600}); fs.renameSync(file+'.tmp',file); }
function request(url, body = 'private-body', {partial = false} = {}) {
  const out = {text:'',status:null,headers:null,ended:false,closed:false,sent:false};
  out.response = new Promise((resolve,reject) => {
    const req = http.request(url+'/v1/messages',{method:'POST',headers:partial?{'content-length':100}:{}},res => {
      out.status=res.statusCode;out.headers=res.headers;res.setEncoding('utf8');
      res.on('data',chunk=>out.text+=chunk);
      res.once('end',()=>{out.ended=true;resolve({status:out.status,body:out.text,headers:out.headers});});
      res.once('close',()=>{out.closed=true;});res.on('error',reject);
    });
    out.req=req;clients.add(req);req.once('close',()=>{clients.delete(req);out.closed=true;});
    req.on('error',reject);req.once('finish',()=>{out.sent=true;});
    if(partial){req.flushHeaders();req.write(body,()=>{out.sent=true;});}else req.end(body);
  });
  out.response.catch(()=>{}); // intentionally cancelled clients are observed
  return out;
}
async function makeWorker(options={}) {
  const dir=path.join(root,'session-'+ ++sequence);fs.mkdirSync(dir,{mode:0o700});
  const url='http://127.0.0.1:'+server.address().port;
  const started=path.join(dir,'started'),release=path.join(dir,'release'),stopped=path.join(dir,'stopped');
  const filename=options.failed?'failed':'backend.json';
  const record=options.rawRecord ?? {url:options.backendURL??url,context:options.context===undefined?cap:options.context,
    model:options.model??model,service:options.service};
  fs.writeFileSync(path.join(dir,'worker.js'),`const fs=require('node:fs'),{spawn,execFileSync}=require('node:child_process');
    const [started,release,stopped,output,raw,mode,patch]=process.argv.slice(2);
    let record=raw,adapter;
    if(mode==='songe-dynamic'&&raw!=='failed'){
      const value=JSON.parse(raw);
      adapter=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      const stamp=pid=>execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
      value.adapter={pid:adapter.pid,parent:process.pid,stamp:stamp(adapter.pid),parentStamp:stamp(process.pid),role:'adapter',url:value.url,model:value.model,...JSON.parse(patch)};
      record=JSON.stringify(value);
    }
    let published=false;const timer=setInterval(()=>{if(!published&&fs.existsSync(release)){
      published=true;fs.writeFileSync(output+'.tmp',record);fs.renameSync(output+'.tmp',output);}},10);
    process.on('SIGTERM',()=>{clearInterval(timer);const finish=()=>{fs.writeFileSync(stopped,'stopped');process.exit(0);};if(adapter&&adapter.exitCode===null&&adapter.signalCode===null){adapter.once('close',finish);adapter.kill('SIGTERM');}else finish();});
    fs.writeFileSync(started,'started');
  `);
  const worker=child([path.join(dir,'worker.js'),started,release,stopped,path.join(dir,filename),options.failed?'failed':JSON.stringify(record),options.mode??'',JSON.stringify(options.adapterPatch??{})]);
  await until(()=>fs.existsSync(started), 'worker did not install cleanup handler');
  const registration={pid:worker.pid,parent:process.pid,stamp:psStamp(worker.pid),parentStamp:psStamp(process.pid),role:'worker'};
  atomic(path.join(dir,'worker.json'),options.registrationPatch ? {...registration,...options.registrationPatch} : registration);
  const args=[gate,'wait',dir,String(worker.pid),String(process.pid),options.mode?'http://127.0.0.1:1':url,
    options.cap===null?'':String(options.cap??cap),model,...(options.mode?[options.mode]:[])];
  const item={dir,worker,stopped,release,args,filename};
  item.publish=async()=>{fs.writeFileSync(release,'ready');await until(()=>fs.existsSync(path.join(dir,filename)), 'worker result not published');};
  return item;
}
async function start(options={}) {
  const item=await makeWorker(options);
  if(options.early) await item.publish();
  item.gate=child(item.args);
  atomic(path.join(item.dir,'gate.json'),{pid:item.gate.pid,parent:process.pid,stamp:psStamp(item.gate.pid),parentStamp:psStamp(process.pid),role:'gate'});
  const file=path.join(item.dir,'frontend.json');
  await until(()=>fs.existsSync(file)||item.gate.done(), 'gate neither opened nor exited');
  if(fs.existsSync(file)) item.frontend=JSON.parse(fs.readFileSync(file));
  if(!options.early){assert.ok(item.frontend,item.gate.errors());assert.equal(item.frontend.loading,true,'withheld worker record must remain pending');}
  return item;
}
async function stop(item) {
  const result=await run([gate,'stop',item.dir]);assert.equal(result.code,0,result.err);
  assert.equal((await exited(item.gate,'gate did not stop')).code,0,item.gate.errors());
  assert.equal((await exited(item.worker,'owned worker did not stop')).code,0,item.worker.errors());
  assert.ok(fs.existsSync(item.stopped));
}
async function releasedResponse(item,body='private-body') {
  const pending=request(item.frontend.url,body);
  await until(()=>pending.sent,'fixture upload not sent');
  await item.publish();return pending.response;
}
(async()=>{
  let seen=[],holds=[];
  server=http.createServer((req,res)=>{
    let body='';req.on('data',chunk=>body+=chunk);req.on('error',()=>{});
    req.on('end',()=>{
      seen.push(body);
      if(body.startsWith('hold-')){
        const hold={res,body,closed:false,complete:false};holds.push(hold);
        res.once('close',()=>hold.closed=true);res.once('finish',()=>hold.complete=true);
        res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: message_start\ndata: {"type":"message_start"}\n\n');return;
      }
      res.writeHead(207,{'x-local-fixture':'unchanged'});res.end(body);
    });
  });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const cold=await start();assert.equal(cold.frontend.context,cap);
  const pending=request(cold.frontend.url);await until(()=>pending.sent,'pending upload not sent');assert.equal(seen.length,0);assert.equal(pending.ended,false);
  await cold.publish();const response=await pending.response;assert.equal(response.status,207);assert.equal(response.body,'private-body');assert.equal(response.headers['x-local-fixture'],'unchanged');assert.equal(seen.length,1);await stop(cold);assert.equal(server.listening,true);
  console.log('ok local wait - frontend opens while readiness withheld; queued body/status unchanged and owned worker stopped');

  const sole=await start();const duplicate=child(sole.args);const rejected=await exited(duplicate,'duplicate gate must reject');
  assert.notEqual(rejected.code,0);assert.match(duplicate.errors(),/registration|identity changed/);assert.equal(fs.existsSync(sole.stopped),false,'rejected duplicate must not stop the first gate worker');
  assert.equal((await releasedResponse(sole,'sole')).status,207);await stop(sole);
  console.log('ok local wait - sibling gate cannot claim or clean the first registered gate worker');

  seen=[];const cancelled=await start();const abandoned=request(cancelled.frontend.url,'abandoned',{partial:true});
  await until(()=>abandoned.sent,'partial upload never reached the gate socket');abandoned.req.destroy();await until(()=>abandoned.closed,'abandoned upload did not close');await cancelled.publish();
  const next=await request(cancelled.frontend.url,'kept').response;assert.equal(next.status,207);assert.deepEqual(seen,['kept']);await stop(cancelled);
  console.log('ok local wait - cancelled pending partial input never forwards');

  const failed=await start({failed:true});const error=await releasedResponse(failed);assert.equal(error.status,503);assert.match(error.body,/could not start/);await stop(failed);
  const early=await start({failed:true,early:true});assert.equal(early.frontend,undefined,'early startup failure must not publish a usable frontend');
  assert.notEqual((await exited(early.gate,'early failed gate did not exit')).code,0);assert.ok(fs.existsSync(early.stopped));
  console.log('ok local wait - startup failures before frontend and after frontend remain distinct');

  for(const [options,expected,detail] of [
    [{context:524288},503,/CROUTER_LOCAL_WAIT_FOR_READY=1/],
    [{context:null,cap:null},207], [{context:524288,cap:null},207], [{context:null},207],
    ...[0,false,'524288'].map(context=>[{context,cap:null},503]),
    [{mode:'songe-dynamic',service:'songe'},207],
    ...[{stamp:'wrong-birth'},{parent:1},{role:'worker'},{url:'http://127.0.0.1:1'}].map(adapterPatch=>[{mode:'songe-dynamic',service:'songe',adapterPatch},503]),
    ...['https://127.0.0.1:1234','http://example.com:1234','http://user:pass@127.0.0.1:1234','http://127.0.0.1:1234/private','http://127.0.0.1:1234?query=1','http://127.0.0.1:1234#fragment'].map(backendURL=>[{mode:'songe-dynamic',service:'songe',backendURL},503]),
    ...[{mode:'songe-dynamic',service:'other'},{mode:'songe-dynamic',service:'songe',model:'other-model'},{backendURL:'http://127.0.0.1:1'},{context:2097152,mode:'songe-dynamic',service:'songe'}].map(options=>[options,503]),
  ]){
    seen=[];const item=await start(options);assert.equal(item.frontend.context,options.cap===null?null:cap);
    assert.equal(item.frontend.context_pending,true);const result=await releasedResponse(item);
    assert.equal(result.status,expected,JSON.stringify(options));if(detail)assert.match(result.body,detail);assert.equal(seen.length,expected===207?1:0);
    await stop(item);
  }
  console.log('ok local wait - context, unknown limits, dynamic origin, service and model binding all fail closed as appropriate');

  const loading=await start();await stop(loading);assert.equal(fs.existsSync(path.join(loading.dir,'backend.json')),false);
  const wrong=path.join(root,'bad-owner');fs.mkdirSync(wrong);const bad=await run([gate,'wait',wrong,String(process.pid),String(process.pid),'http://127.0.0.1:'+server.address().port,String(cap),model]);assert.notEqual(bad.code,0);assert.match(bad.err,/ownership cannot be verified|registration/i);assert.equal(fs.existsSync(path.join(wrong,'frontend.json')),false);
  for(const url of ['http://example.com:1234','http://user:pass@127.0.0.1:1234','http://127.0.0.1:1234/private']){
    const dir=path.join(root,'bad-url-'+ ++sequence);fs.mkdirSync(dir);const invalid=await run([gate,'wait',dir,String(process.pid),String(process.pid),url,String(cap),model]);assert.notEqual(invalid.code,0);assert.match(invalid.err,/binding/);
  }
  console.log('ok local wait - loading exit and invalid owner/endpoint checks');

  // No stale routing to a still-listening native port after the owned worker dies.
  seen=[];const dead=await start();assert.equal((await releasedResponse(dead,'before-death')).status,207);
  dead.worker.kill('SIGTERM');await exited(dead.worker,'fixture worker did not exit');
  const after=await request(dead.frontend.url,'must-not-forward').response;
  assert.equal(after.status,503,'worker death invalidates future dispatch even when the old backend port is still listening');
  assert.deepEqual(seen,['before-death']);const stopped=await run([gate,'stop',dead.dir]);assert.equal(stopped.code,0,stopped.err);await exited(dead.gate,'dead-worker gate did not exit');
  console.log('ok local wait - worker death after readiness blocks stale dispatch');

  // The shared gate is not allowed to claim a worker just because a caller
  // can name its real PID and parent. Only the actual session parent may launch it.
  const foreign=await makeWorker();const attackerFile=path.join(foreign.dir,'attacker.js');
  fs.writeFileSync(attackerFile,`const {spawn}=require('node:child_process');const gate=spawn(process.execPath,process.argv.slice(2),{stdio:'inherit'});const timer=setTimeout(()=>gate.kill('SIGTERM'),2000);gate.once('exit',code=>{clearTimeout(timer);process.exit(code??1);});`);
  const attacker=child([attackerFile,...foreign.args]);const attackResult=await exited(attacker,'foreign gate should fail/exit');
  assert.notEqual(attackResult.code,0,'foreign gate cannot bind another parent\'s worker');assert.equal(fs.existsSync(path.join(foreign.dir,'frontend.json')),false);assert.equal(fs.existsSync(foreign.stopped),false);foreign.worker.kill('SIGTERM');await exited(foreign.worker,'fixture worker cleanup');
  const forged=await makeWorker({registrationPatch:{parentStamp:'wrong-parent-stamp'}});const forgedGate=child(forged.args);const forgedResult=await exited(forgedGate,'forged registration must fail');assert.notEqual(forgedResult.code,0);assert.equal(fs.existsSync(path.join(forged.dir,'frontend.json')),false);assert.equal(fs.existsSync(forged.stopped),false);forged.worker.kill('SIGTERM');await exited(forged.worker,'fixture worker cleanup');
  console.log('ok local wait - foreign parent and forged registration cannot stop another worker');

  // Saturate only the live pending queue, cancel clients, then reuse the slots.
  seen=[];const queued=await start();const waiting=Array.from({length:65},(_,i)=>request(queued.frontend.url,'queued-'+i));
  await until(()=>waiting.some(client=>client.status===429),'queue did not report the 64-request cap');
  const accepted=waiting.filter(client=>client.status===null);assert.equal(accepted.length,64);
  const kept=accepted.pop();for(const abandoned of accepted)abandoned.req.destroy();await until(()=>accepted.every(c=>c.closed),'pending slots did not close');
  const recycled=request(queued.frontend.url,'recycled');await until(()=>recycled.sent,'recycled slot upload failed');await queued.publish();
  assert.equal((await kept.response).status,207);assert.equal((await recycled.response).status,207);assert.equal(seen.length,2);assert.ok(seen.includes('recycled'));await stop(queued);
  console.log('ok local wait - cancelled queue entries release slots and never replay on readiness');

  seen=[];holds=[];const active=await start();await active.publish();const one=request(active.frontend.url,'hold-one'),two=request(active.frontend.url,'hold-two');
  await until(()=>one.text.includes('message_start')&&two.text.includes('message_start'),'native streams did not arrive');one.req.destroy();
  await until(()=>holds.some(hold=>hold.body==='hold-one'&&hold.closed&&!hold.complete),'cancelled native SSE transport did not close');
  const survivor=holds.find(hold=>hold.body==='hold-two'&&!hold.closed);assert.ok(survivor);survivor.res.end('event: message_stop\ndata: {}\n\n');assert.equal((await two.response).status,200);assert.match(two.text,/message_stop/);assert.equal(one.ended,false);
  assert.equal((await request(active.frontend.url,'next').response).status,207);await stop(active);
  console.log('ok local wait - active cancellation releases only its upstream and preserves concurrent response');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  clients.forEach(req=>req.destroy());for(const proc of children)proc.kill('SIGTERM');
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await Promise.all([...children].map(proc=>proc.exit));fs.rmSync(root,{recursive:true,force:true});
});
