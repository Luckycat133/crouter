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
const {createProbe} = require('./wait-gate-probe.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-local-gate-'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = new Set(), clients = new Set();
let server, sequence = 0;
const model = 'inkling-2-mini:latest';
const selected=process.argv[2];
if(selected&&!['dispatch-race','ownership-race','early-response','songe-peer-replacement'].includes(selected))throw Error('invalid gate fixture case');
const cap = 1048576;
const psStamp = pid => execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
  encoding:'utf8', env:{...process.env, LC_ALL:'C', LANG:'C'},
}).trim();
function child(args, env=process.env) {
  const proc = spawn(process.execPath, args, {stdio:['ignore','pipe','pipe'], env});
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
function request(url, body = 'private-body', {partial = false, id} = {}) {
  const out = {id,text:'',status:null,headers:null,ended:false,closed:false,sent:false};
  out.response = new Promise((resolve,reject) => {
    const req = http.request(url+'/v1/messages',{method:'POST',headers:{...(partial?{'content-length':100}:{}), ...(id?{'x-crouter-fixture-id':id}:{})}},res => {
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
  const adapterFile=path.join(dir,'adapter-child.js'),adapterPort=path.join(dir,'adapter-port'),detach=path.join(dir,'adapter-detach'),detached=path.join(dir,'adapter-detached'),restore=path.join(dir,'adapter-restore'),restored=path.join(dir,'adapter-restored');
  // The dynamic positive is a real adapter subprocess, not an unrelated
  // same-port HTTP server carried in a live dummy PID receipt.
  fs.writeFileSync(adapterFile,`const fs=require('node:fs'),http=require('node:http');const [origin,portFile,detach,detached,restore,restored]=process.argv.slice(2);
    const server=http.createServer((req,res)=>{const outgoing=http.request(origin+req.url,{method:req.method,headers:{...req.headers,connection:'close'}},response=>{res.writeHead(response.statusCode,response.headers);response.pipe(res);});outgoing.on('error',()=>res.destroy());res.once('close',()=>outgoing.destroy());req.pipe(outgoing);});
    let port,phase=0;server.listen(0,'127.0.0.1',()=>{port=server.address().port;fs.writeFileSync(portFile+'.tmp',String(port));fs.renameSync(portFile+'.tmp',portFile);});
    const timer=setInterval(()=>{if(phase===0&&fs.existsSync(detach)){phase=1;server.close(()=>fs.writeFileSync(detached,'done'));server.closeAllConnections();}if(phase===1&&fs.existsSync(restore)){phase=2;server.listen(port,'127.0.0.1',()=>fs.writeFileSync(restored,'done'));}},10);
    process.on('SIGTERM',()=>{clearInterval(timer);server.closeAllConnections();server.close(()=>process.exit(0));});
  `);

  const filename=options.failed?'failed':'backend.json';
  const record=options.rawRecord ?? {url:options.backendURL??url,context:options.context===undefined?cap:options.context,
    model:options.model??model,service:options.service};
  fs.writeFileSync(path.join(dir,'worker.js'),`const fs=require('node:fs'),{spawn,execFileSync}=require('node:child_process');
    const [started,release,stopped,output,raw,mode,patch,adapterFile,adapterPort,detach,detached,restore,restored,origin,explicitURL]=process.argv.slice(2);
    let record=raw,adapter;
    let adapterReady=mode!=='songe-dynamic'||raw==='failed';
    if(!adapterReady){
      const value=JSON.parse(raw);
      adapter=spawn(process.execPath,[adapterFile,origin,adapterPort,detach,detached,restore,restored],{stdio:'ignore'});
      const stamp=pid=>execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
      const waiting=setInterval(()=>{if(fs.existsSync(adapterPort)){clearInterval(waiting);if(explicitURL!=='yes')value.url='http://127.0.0.1:'+fs.readFileSync(adapterPort,'utf8');
        value.adapter={pid:adapter.pid,parent:process.pid,stamp:stamp(adapter.pid),parentStamp:stamp(process.pid),role:'adapter',url:value.url,model:value.model,...JSON.parse(patch)};
        record=JSON.stringify(value);adapterReady=true;}},10);
    }
    let published=false;const timer=setInterval(()=>{if(!published&&adapterReady&&fs.existsSync(release)){
      published=true;fs.writeFileSync(output+'.tmp',record);fs.renameSync(output+'.tmp',output);}},10);
    process.on('SIGTERM',()=>{clearInterval(timer);const finish=()=>{fs.writeFileSync(stopped,'stopped');process.exit(0);};if(adapter&&adapter.exitCode===null&&adapter.signalCode===null){adapter.once('close',finish);adapter.kill('SIGTERM');}else finish();});
    fs.writeFileSync(started,'started');
  `);
  const worker=child([path.join(dir,'worker.js'),started,release,stopped,path.join(dir,filename),options.failed?'failed':JSON.stringify(record),options.mode??'',JSON.stringify(options.adapterPatch??{}),adapterFile,adapterPort,detach,detached,restore,restored,url,options.backendURL!==undefined||options.rawRecord!==undefined?'yes':'no']);
  await until(()=>fs.existsSync(started), 'worker did not install cleanup handler');
  const registration={pid:worker.pid,parent:process.pid,stamp:psStamp(worker.pid),parentStamp:psStamp(process.pid),role:'worker'};
  atomic(path.join(dir,'worker.json'),options.registrationPatch ? {...registration,...options.registrationPatch} : registration);
  const args=[gate,'wait',dir,String(worker.pid),String(process.pid),options.mode?'http://127.0.0.1:1':url,
    options.cap===null?'':String(options.cap??cap),model,...(options.mode?[options.mode]:[])];
  const item={dir,worker,stopped,release,args,filename,detach,detached,restore,restored};
  item.publish=async()=>{fs.writeFileSync(release,'ready');await until(()=>fs.existsSync(path.join(dir,filename)), 'worker result not published');};
  return item;
}
async function start(options={}) {
  const item=await makeWorker(options);
  if(options.early) await item.publish();
  item.probe=createProbe(path.join(item.dir,'probe'),{blockIdentity:options.blockIdentity});
  item.gate=child([...item.probe.args,...item.args],item.probe.env);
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
    if(req.headers['x-crouter-fixture-id']==='early-native'){
      seen.push('early-native');req.on('error',()=>{});
      res.writeHead(413,{'content-type':'text/plain','connection':'keep-alive','x-local-fixture':'early'});
      res.end('native declined before upload finished');return;
    }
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
  if(!selected){
  const cold=await start();assert.equal(cold.frontend.context,cap);
  const pending=request(cold.frontend.url);await until(()=>pending.sent,'pending upload not sent');assert.equal(seen.length,0);assert.equal(pending.ended,false);
  await cold.publish();const response=await pending.response;assert.equal(response.status,207);assert.equal(response.body,'private-body');assert.equal(response.headers['x-local-fixture'],'unchanged');assert.equal(seen.length,1);await stop(cold);assert.equal(server.listening,true);
  console.log('ok local wait - frontend opens while readiness withheld; queued body/status unchanged and owned worker stopped');

  const sole=await start();const duplicate=child(sole.args);const rejected=await exited(duplicate,'duplicate gate must reject');
  assert.notEqual(rejected.code,0);assert.match(duplicate.errors(),/registration|identity changed/);assert.equal(fs.existsSync(sole.stopped),false,'rejected duplicate must not stop the first gate worker');
  assert.equal((await releasedResponse(sole,'sole')).status,207);await stop(sole);
  console.log('ok local wait - sibling gate cannot claim or clean the first registered gate worker');

  seen=[];const cancelled=await start();const abandoned=request(cancelled.frontend.url,'abandoned',{partial:true,id:'partial'});
  await until(()=>abandoned.sent&&cancelled.probe.has('received-partial'),'partial upload never reached the gate socket');abandoned.req.destroy();await until(()=>abandoned.closed&&cancelled.probe.has('closed-partial'),'abandoned upload did not close at the gate');await cancelled.publish();
  const next=await request(cancelled.frontend.url,'kept').response;assert.equal(next.status,207);assert.deepEqual(seen,['kept']);await stop(cancelled);
  console.log('ok local wait - cancelled pending partial input never forwards');

  const failed=await start({failed:true});const error=await releasedResponse(failed);assert.equal(error.status,503);assert.match(error.body,/could not start/);await stop(failed);
  const early=await start({failed:true,early:true});assert.equal(early.frontend,undefined,'early startup failure must not publish a usable frontend');
  assert.notEqual((await exited(early.gate,'early failed gate did not exit')).code,0);assert.ok(fs.existsSync(early.stopped));
  const earlyReady=await start({early:true,context:131072});
  assert.ok(earlyReady.frontend,earlyReady.gate.errors());assert.equal(earlyReady.frontend.loading,false);
  assert.equal(earlyReady.frontend.context_pending,false);assert.equal(earlyReady.frontend.context,131072);
  assert.equal((await request(earlyReady.frontend.url,'early-ready').response).status,207);await stop(earlyReady);
  console.log('ok local wait - startup failures before frontend and after frontend remain distinct; preexisting readiness keeps its exact context');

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

  seen=[];const adapterLost=await start({mode:'songe-dynamic',service:'songe'});
  assert.equal((await releasedResponse(adapterLost,'before-adapter-death')).status,207);
  const adapter=JSON.parse(fs.readFileSync(path.join(adapterLost.dir,'backend.json'),'utf8')).adapter;
  process.kill(adapter.pid,'SIGTERM');
  await until(()=>{try{process.kill(adapter.pid,0);return false;}catch(error){return error.code==='ESRCH';}},'owned fixture adapter did not exit');
  const afterAdapter=await request(adapterLost.frontend.url,'must-not-replay').response;
  assert.equal(afterAdapter.status,503);assert.match(afterAdapter.body,/Songe adapter exited/);
  assert.deepEqual(seen,['before-adapter-death']);assert.equal(adapterLost.worker.done(),false);await stop(adapterLost);
  console.log('ok local wait - Songe adapter death revokes the exact endpoint without treating a live worker as readiness');

  // The shared gate is not allowed to claim a worker just because a caller
  // can name its real PID and parent. Only the actual session parent may launch it.
  const foreign=await makeWorker();const attackerFile=path.join(foreign.dir,'attacker.js');
  fs.writeFileSync(attackerFile,`const {spawn}=require('node:child_process');const gate=spawn(process.execPath,process.argv.slice(2),{stdio:'inherit'});const timer=setTimeout(()=>gate.kill('SIGTERM'),2000);gate.once('exit',code=>{clearTimeout(timer);process.exit(code??1);});`);
  const attacker=child([attackerFile,...foreign.args]);const attackResult=await exited(attacker,'foreign gate should fail/exit');
  assert.notEqual(attackResult.code,0,'foreign gate cannot bind another parent\'s worker');assert.equal(fs.existsSync(path.join(foreign.dir,'frontend.json')),false);assert.equal(fs.existsSync(foreign.stopped),false);foreign.worker.kill('SIGTERM');await exited(foreign.worker,'fixture worker cleanup');
  const forged=await makeWorker({registrationPatch:{parentStamp:'wrong-parent-stamp'}});const forgedGate=child(forged.args);const forgedResult=await exited(forgedGate,'forged registration must fail');assert.notEqual(forgedResult.code,0);assert.equal(fs.existsSync(path.join(forged.dir,'frontend.json')),false);assert.equal(fs.existsSync(forged.stopped),false);forged.worker.kill('SIGTERM');await exited(forged.worker,'fixture worker cleanup');
  console.log('ok local wait - foreign parent and forged registration cannot stop another worker');

  }
  if(!selected||selected==='songe-peer-replacement'){
    seen=[];const item=await start({mode:'songe-dynamic',service:'songe'});
    assert.equal((await releasedResponse(item,'warm-songe')).status,207);
    const backend=JSON.parse(fs.readFileSync(path.join(item.dir,'backend.json'),'utf8')),adapter=backend.adapter;
    fs.writeFileSync(item.detach,'yes');await until(()=>fs.existsSync(item.detached),'owned adapter did not relinquish its own port');
    assert.equal(psStamp(adapter.pid),adapter.stamp,'owned adapter must be alive throughout replacement');
    let foreignHits=0;const foreign=http.createServer((req,res)=>{foreignHits++;req.resume();res.end('FOREIGN');});
    await new Promise((resolve,reject)=>{foreign.once('error',reject);foreign.listen(Number(new URL(backend.url).port),'127.0.0.1',resolve);});
    try{
      const reply=await request(item.frontend.url,'synthetic-private-adapter').response;
      assert.equal(reply.status,503,'same-port replacement received a request while the original adapter PID was alive');assert.equal(foreignHits,0);assert.deepEqual(seen,['warm-songe']);
    }finally{foreign.closeAllConnections();await new Promise(resolve=>foreign.close(resolve));}
    fs.writeFileSync(item.restore,'yes');await until(()=>fs.existsSync(item.restored),'owned adapter did not recover its port');
    assert.equal((await request(item.frontend.url,'restored-songe').response).status,207);assert.deepEqual(seen,['warm-songe','restored-songe']);
    await stop(item);console.log('ok local wait - live Songe child cannot authorize a replacement socket; same exact child can recover');
  }
  if(selected==='songe-peer-replacement')return;

  // A deterministic race: the first admission is stalled while the remote
  // clients close. A synchronous readiness fan-out would immediately commit
  // every remaining queued request without polling the cancellation events.
  if(!selected||selected==='dispatch-race'){
    seen=[];const race=await start();
    const first=request(race.frontend.url,'first',{id:'first'});
    await until(()=>race.probe.has('received-first'),'first request did not reach gate');
    const ids=Array.from({length:12},(_,i)=>'abandon-'+i);
    const dropping=ids.map(id=>request(race.frontend.url,id,{id}));
    const keeper=request(race.frontend.url,'keeper',{id:'keeper'});
    await until(()=>[...ids,'keeper'].every(id=>race.probe.has('received-'+id)),'requests did not reach gate');
    race.probe.set('hold-admission','first');
    await race.publish();
    await until(()=>race.probe.has('held-admission'),'first admission did not reach fixture barrier');
    try{
      for(const item of dropping)item.req.destroy();
      await until(()=>dropping.every(item=>item.closed),'cancelled transports did not close locally');
    }finally{race.probe.set('released-admission');}
    assert.equal((await first.response).status,207);assert.equal((await keeper.response).status,207);
    await until(()=>ids.every(id=>race.probe.has('closed-'+id)),'gate did not observe remote cancellation');
    assert.deepEqual(ids.filter(id=>race.probe.has('native-'+id)),[],'queued client cancellations must fence native admission after an I/O turn');
    assert.deepEqual(seen.sort(),['first','keeper']);await stop(race);
    console.log('ok local wait - readiness fan-out polls remote cancellations between native admissions');
  }
  if(selected==='dispatch-race')return;

  if(!selected||selected==='ownership-race'){
    // Hold real ps output only after the frontend has proven ready. The gate
    // must still observe the cancellation and free this exact request while
    // its identity probe is blocked (no real process is spoofed).
    seen=[];const slow=await start({blockIdentity:true});
    assert.equal((await releasedResponse(slow,'warm-identity')).status,207);
    slow.probe.set('hold-identity');
    const aborted=request(slow.frontend.url,'must-not-forward',{id:'blocked-identity'});
    try{
      await until(()=>slow.probe.has('held-identity')&&slow.probe.has('received-blocked-identity'),'ownership check did not reach barrier');
      aborted.req.destroy();
      await until(()=>aborted.closed&&slow.probe.has('closed-blocked-identity'),'blocked ownership check starved server-side cancellation');
      assert.equal(slow.probe.has('native-blocked-identity'),false);
    }finally{slow.probe.set('released-identity');}
    assert.equal((await request(slow.frontend.url,'survives-identity').response).status,207);
    assert.deepEqual(seen,['warm-identity','survives-identity']);
    await stop(slow);
    console.log('ok local wait - blocked identity inspection does not starve cancellation or the next admission');
  }
  if(selected==='ownership-race')return;

  if(!selected||selected==='early-response'){
    seen=[];const earlyResponse=await start();await earlyResponse.publish();
    const partial=request(earlyResponse.frontend.url,'partial',{partial:true,id:'early-native'});
    const rejected=await partial.response;
    assert.equal(rejected.status,413);assert.equal(rejected.headers['x-local-fixture'],'early');
    assert.equal(rejected.body,'native declined before upload finished');
    assert.equal(rejected.headers.connection,'close','unfinished native upload cannot return a reusable downstream socket');
    await until(()=>partial.closed,'native early response did not close incomplete client upload');
    assert.equal((await request(earlyResponse.frontend.url,'next-after-rejection').response).status,207);
    assert.deepEqual(seen,['early-native','next-after-rejection']);
    await stop(earlyResponse);
    console.log('ok local wait - native early response preserves payload and closes unfinished upload safely');
  }
  if(selected==='early-response')return;

  // Saturate only the live pending queue, cancel clients, then reuse the slots.
  seen=[];const queued=await start();const waiting=Array.from({length:65},(_,i)=>request(queued.frontend.url,'queued-'+i,{id:'queued-'+i}));
  await until(()=>waiting.some(client=>client.status===429)&&waiting.every(c=>queued.probe.has('received-'+c.id)),'queue did not report the 64-request cap');
  const accepted=waiting.filter(client=>client.status===null);assert.equal(accepted.length,64);
  const kept=accepted.pop();for(const abandoned of accepted)abandoned.req.destroy();await until(()=>accepted.every(c=>c.closed&&queued.probe.has('closed-'+c.id)),'pending slots did not close at the gate');
  const recycled=request(queued.frontend.url,'recycled',{id:'recycled'});await until(()=>recycled.sent&&queued.probe.has('received-recycled'),'recycled slot upload failed');await queued.publish();
  assert.equal((await kept.response).status,207);assert.equal((await recycled.response).status,207);assert.equal(seen.length,2);assert.ok(seen.includes('recycled'));assert.deepEqual(accepted.filter(c=>queued.probe.has('native-'+c.id)),[],'cancelled slots did not open native HTTP requests');await stop(queued);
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
