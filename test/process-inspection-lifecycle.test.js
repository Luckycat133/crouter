'use strict';
// Real loopback sockets and private synthetic inspection children; never
// inspect a real provider/model or signal an unrelated process.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),http=require('node:http');
const {once}=require('node:events'),{execFileSync}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const session=require('../lib/session-process.js');
const endpoint=require('../lib/local-endpoint.js');
const {boundedInspection}=require('../lib/local-runtime-endpoint.js');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const block=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const realPs=execFileSync('/bin/sh',['-c','command -v ps'],{encoding:'utf8'}).trim();
async function until(predicate,message,timeout=5000){const deadline=performance.now()+timeout;while(!predicate()){assert.ok(performance.now()<deadline,message);await pause(10);}}
const live=record=>{const current=record&&session.identity(record.pid);return session.alive(current)&&session.sameBirth(record,current);};
function killKnown(record){if(live(record))try{process.kill(record.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}}
function stubborn(t,name){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-inspector-')),bin=path.join(dir,'bin'),marker=path.join(dir,'child.json');
 fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,name),`#!${process.execPath}\nconst fs=require('node:fs'),{execFileSync}=require('node:child_process');\nprocess.on('SIGTERM',()=>{});const stamp=execFileSync(${JSON.stringify(realPs)},['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();\nconst marker=${JSON.stringify(marker)};fs.writeFileSync(marker+'.tmp',JSON.stringify({pid:process.pid,stamp}));fs.renameSync(marker+'.tmp',marker);setInterval(()=>{},1000);\n`,{mode:0o700});
 const record=()=>fs.existsSync(marker)?JSON.parse(fs.readFileSync(marker,'utf8')):null;
 t.after(async()=>{const r=record();if(r){killKnown(r);await until(()=>!live(r),'private inspector was not cleaned');}fs.rmSync(dir,{recursive:true,force:true});});
 return {bin,record,marker,ready:async()=>{await until(()=>record()!==null,'private inspection child did not start');return record();}};
}
async function rawSocket(t){
 const sockets=new Set(),received=[];
 const server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('data',c=>received.push(String(c)));socket.once('close',()=>sockets.delete(socket));});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const port=server.address().port,record=session.identity(process.pid);
 const peer=net.createConnection({host:'127.0.0.1',port});peer.on('error',()=>{});await once(peer,'connect');
 t.after(async()=>{peer.destroy();for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));});
 return {peer,port,record,received};
}
test('cancelled ps inspection retains its physical operation until the exact TERM-resistant child is gone',{timeout:10000},async t=>{
 const f=stubborn(t,'ps'),modulePath=require.resolve('../lib/session-process.js'),cached=require.cache[modulePath],old=process.env.PATH;
 let synthetic;
 try{process.env.PATH=f.bin+path.delimiter+old;delete require.cache[modulePath];synthetic=require(modulePath);}
 finally{require.cache[modulePath]=cached;process.env.PATH=old;}
 const controller=new AbortController(),operation=synthetic.identityAsync(process.pid,controller.signal);
 const record=await f.ready();assert.ok(live(record));
 controller.abort();
 assert.equal(await operation,null);
 assert.equal(session.sameBirth(record,session.identity(record.pid)),false,'cancelled ps promise returned before its exact inspection child was reaped');
});
test('Darwin-style lsof cancellation reaps the actual TERM-resistant helper before releasing peer verification',{timeout:10000},async t=>{
 const f=stubborn(t,'lsof'),socket=await rawSocket(t),controller=new AbortController(),old=process.env.PATH;
 const originalExists=fs.existsSync,known=new Set(endpoint.lsofPaths('darwin').filter(path.isAbsolute));
 try{
  // Simulate a system without the standard absolute inspector path. Only
  // this private PATH executable is allowed to run in the fallback branch.
  process.env.PATH=f.bin+path.delimiter+old;fs.existsSync=p=>known.has(String(p))?false:originalExists(p);
  const pending=endpoint.ownsExactPeer(socket.peer,socket.record,socket.port,controller.signal,{platform:'darwin'});
  const record=await f.ready();assert.ok(live(record));controller.abort();
  assert.equal(await pending,false);assert.equal(session.sameBirth(record,session.identity(record.pid)),false,'peer proof released before its exact inspector was reaped');
  assert.deepEqual(socket.received,[]);
 }finally{process.env.PATH=old;fs.existsSync=originalExists;}
});
test('an exact procfs result that arrives after the original two-second proof deadline cannot authorize a real peer',{timeout:10000},async t=>{
 const f=await rawSocket(t),start=performance.now();
 const verified=await endpoint.ownsExactPeer(f.peer,f.record,f.port,undefined,{platform:'linux',procLookup:async()=>{await pause(endpoint.STATUS_TIMEOUT_MS+70);return true;}});
 assert.ok(performance.now()-start>=endpoint.STATUS_TIMEOUT_MS);
 assert.equal(verified,false,'a late exact owner result authorized HTTP after the proof window expired');
 assert.deepEqual(f.received,[]);
});
test('actual metadata completion is rejected when decoding crosses the probe deadline before the timer callback',{timeout:10000},async t=>{
 const server=http.createServer((_req,res)=>res.end(JSON.stringify({marker:'slow-proof-sentinel'})));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const record={process:session.identity(process.pid),port:server.address().port};
 const previous=JSON.parse;let decoded=false;
 try{
  JSON.parse=(input,...args)=>{if(String(input).includes('slow-proof-sentinel')){decoded=true;block(1100);}return previous(input,...args);};
  await assert.rejects(endpoint.probeJson(record,'/status',{timeout:1000}),/timeout|cancel/i,'late metadata was accepted');
  assert.equal(decoded,true,'fixture did not reach actual metadata decoding');
 }finally{JSON.parse=previous;}
});
test('bounded readiness cannot be extended by a wall-clock setback while an elapsed permit completes',{timeout:5000},async()=>{
 const realNow=Date.now,frozen=realNow();Date.now=()=>frozen;
 try{
  const result=await boundedInspection(frozen+40,undefined,async()=>{block(80);return {ready:true};});
  assert.equal(result,null,'wall-clock setback and delayed timer returned an expired readiness result');
 }finally{Date.now=realNow;}
});
test('a valid native peer remains usable after its short inspection deadline expires',{timeout:8000},async t=>{
 const received=[],sockets=new Set(),server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('data',c=>received.push(String(c)));socket.once('close',()=>sockets.delete(socket));});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));});
 const scope=new AbortController(),peer=await endpoint.connectVerifiedPeer(session.identity(process.pid),server.address().port,scope.signal,500);
 t.after(()=>peer.destroy());await pause(650);assert.equal(peer.destroyed,false,'proof deadline became the native response lifetime');peer.write('fixture-after-proof');
 await until(()=>received.length>0,'authorized real connection was lost');assert.deepEqual(received,['fixture-after-proof']);
 scope.abort();await until(()=>peer.destroyed,'caller cancellation did not release its own authorized socket');
});
test('registered adapter admits at most four real native sockets while ownership evidence is withheld',{timeout:15000},async t=>{
 if(process.platform!=='linux'||!fs.existsSync('/proc/self/fd')){t.skip('controlled procfs hold requires Linux');return;}
 const crypto=require('node:crypto'),{spawn}=require('node:child_process');
 const {plan}=require('../lib/local-runtime-plan.js'),{modelKey,writeRecord}=require('../lib/local-runtime-registry.js');
 const {bindRegisteredAdapter,adapterStartBinding}=require('../lib/local-runtime-lease.js');
 const {createMlxAdapterServer,resolveMlxConfig}=await import('../lib/anthropic-openai-proxy.mjs');
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-inspection-admission-'))),root=path.join(dir,'state'),source=path.join(dir,'model'),ready=path.join(dir,'port'),accepted=path.join(dir,'connections'),hits=path.join(dir,'hits');
 fs.mkdirSync(root);fs.mkdirSync(source);
 const script=`const fs=require('node:fs'),http=require('node:http');const server=http.createServer((req,res)=>{let s='';req.on('data',c=>s+=c);req.on('end',()=>{fs.appendFileSync(${JSON.stringify(hits)},s+'\\n');res.end(JSON.stringify({choices:[{message:{content:'native-ok'},finish_reason:'stop'}]}));});});server.on('connection',s=>fs.appendFileSync(${JSON.stringify(accepted)},'1\\n'));server.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(ready)},String(server.address().port)));process.on('SIGTERM',()=>{server.closeAllConnections();process.exit(0);});`;
 const native=spawn(process.execPath,['-e',script],{stdio:'ignore'});let adapter,release,holding=true,entered=0;const barrier=new Promise(r=>release=r),previous=fs.promises.opendir,clients=[];
 t.after(async()=>{
   holding=false;release();fs.promises.opendir=previous;
   for(const row of clients)row.req.destroy();
   if(adapter){adapter.closeAllConnections();if(adapter.listening)await new Promise(r=>adapter.close(r));}
   if(native.exitCode===null&&native.signalCode===null){native.kill('SIGTERM');await once(native,'close');}
   fs.rmSync(dir,{recursive:true,force:true});
 });
 await until(()=>fs.existsSync(ready),'private native did not listen');
 const nativePort=Number(fs.readFileSync(ready,'utf8')),probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
 const adapterPort=probe.address().port;await new Promise(r=>probe.close(r));assert.notEqual(nativePort,adapterPort);
 const owner=session.identity(process.pid),peer=session.identity(native.pid),copy=r=>({pid:r.pid,stamp:r.stamp});
 const p=plan({schema:1,provider:'mlx-vlm',backend:'mlx-vlm',id:'fixture/owned',source,binary:process.execPath,python:process.execPath,draft:null,mmproj:null,nativePort,adapterPort,contextTokens:8192,maxOutputTokens:null,effort:null,extraArgs:[],profileSha256:'a'.repeat(64)});
 const key=modelKey(p),file=path.join(root,key,'server.json');fs.mkdirSync(path.dirname(file));
 const r={schema:1,key,phase:'ready',verified:true,plan:p,native:copy(peer),adapter:copy(owner),instance:null,leases:[{token:crypto.randomUUID(),session:copy(owner)}]};writeRecord(file,r);
 const config=resolveMlxConfig([],{MLX_MODEL:p.id,MLX_UPSTREAM_MODEL:source,MLX_INHERIT_DEFAULTS:'1',MLX_PROXY_PORT:String(adapterPort),MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(nativePort)});
 adapter=createMlxAdapterServer(config,bindRegisteredAdapter(adapterStartBinding(root,r),config));adapter.listen(adapterPort,'127.0.0.1');await once(adapter,'listening');
 // Hold only the proof of the private native peer in this process. Raw TCP
 // sockets are real, the registry is real, and the adapter's HTTP path is
 // real; no fake inspector grants permission to dispatch generation.
 fs.promises.opendir=async(file,...args)=>{if(holding&&String(file)==='/proc/'+native.pid+'/fd'){entered++;await barrier;}return previous(file,...args);};
 function send(i){
   const body=JSON.stringify({model:p.id,max_tokens:8,messages:[{role:'user',content:'request-'+i}]});
   const state={i};state.done=new Promise(resolve=>{const q=http.request({host:'127.0.0.1',port:adapterPort,path:'/v1/messages',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));res.on('error',()=>resolve(null));});state.req=q;q.on('error',()=>resolve(null));q.end(body);});
   clients.push(state);return state;
 }
 const active=Array.from({length:4},(_,i)=>send(i));await until(()=>entered>=4,'four physical inspections did not reach the held real peer');
 const queued=Array.from({length:4},(_,i)=>send(i+4)),requests=[...active,...queued];await pause(160);
 const raw=fs.readFileSync(accepted,'utf8').trim().split('\n').length;
 assert.equal(entered,4,'registered adapter exceeded the physical admission pool before proof');
 assert.equal(raw,4,'queued registered requests opened unverified raw native sockets');
 assert.equal(fs.existsSync(hits),false,'native HTTP bytes arrived before exact ownership proof');
 // Cancel some clients while all active proofs are held; a later release
 // cannot revive any of those scopes. Surviving legitimate work still goes on.
 for(const row of requests.slice(4))row.req.destroy();
 holding=false;release();
 const results=await Promise.all(requests.map(row=>row.done));
 assert.ok(results.slice(0,4).every(res=>res?.status===200),'an admitted legitimate request was lost after releasing the proof barrier');
 const log=fs.readFileSync(hits,'utf8');for(const row of requests.slice(4))assert.ok(!log.includes('request-'+row.i+'\"'),'cancelled registered body reached native');
 const fresh=await send(8).done;assert.equal(fresh.status,200,fresh.text);assert.match(fresh.text,/native-ok/);
});
test('session stop deadline remains elapsed under a wall-clock setback and never forces a native child',{timeout:10000},async t=>{
 const {spawn}=require('node:child_process'),f=stubborn(t,'native-wait');
 const child=spawn(path.join(f.bin,'native-wait'),[],{stdio:'ignore'}),record={...await f.ready(),parent:process.pid,role:'synthetic native'};
 assert.equal(child.pid,record.pid);
 const realNow=Date.now,frozen=realNow(),started=performance.now();Date.now=()=>frozen;
 const restore=setTimeout(()=>{Date.now=realNow;},400);
 try{
   await assert.rejects(session.stopOwned(record,frozen+100,{directChild:true}),/still cleaning|deadline/);
   assert.ok(performance.now()-started<300,'wall-clock setback extended the shared stop deadline');
   assert.ok(live(record),'cleanup exceeded its cooperative authority and forced the native child');
 }finally{clearTimeout(restore);Date.now=realNow;}
});
test('shared inspector preserves bounded partial output only for normal nonzero exit, not overflow or spawn failure',{timeout:5000},async t=>{
 const {runInspection}=require('../lib/process-inspection.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-inspection-status-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const partial=await runInspection(process.execPath,['-e','process.stdout.write("partial");process.stderr.write("error");process.exitCode=1'],{timeoutMs:1500,maxBytes:7,captureStderr:true});
 assert.equal(partial.error.code,1);assert.equal(partial.stdout,'partial');assert.equal(partial.stderr,'error');
 const overflow=await runInspection(process.execPath,['-e','process.stdout.write(Buffer.alloc(128))'],{timeoutMs:1500,maxBytes:16});
 assert.equal(overflow.error.code,'ERR_INSPECTION_OUTPUT');assert.equal(overflow.stdout,'');
 const missing=await runInspection(path.join(dir,'not-installed'),[],{timeoutMs:1000});
 assert.equal(missing.error.code,'ENOENT');assert.equal(missing.stdout,'');
});
test('shared helper timeout kills only its actual private inspection child and returns no stale output',{timeout:5000},async t=>{
 const {runInspection}=require('../lib/process-inspection.js'),f=stubborn(t,'inspector');
 const pending=runInspection(path.join(f.bin,'inspector'),[],{timeoutMs:600});
 const record=await f.ready();assert.ok(live(record));
 const result=await pending;assert.equal(result.error.code,'ERR_INSPECTION_TIMEOUT');assert.equal(result.stdout,'');assert.equal(session.sameBirth(record,session.identity(record.pid)),false);
});
test('bounded inspector cannot return a successful child transcript after its timer is overdue',{timeout:5000},async()=>{
 const {runInspection}=require('../lib/process-inspection.js');
 const result=runInspection(process.execPath,['-e','process.stdout.write("valid")'],{timeoutMs:60});
 block(120);
 const settled=await result;assert.equal(settled.error.code,'ERR_INSPECTION_TIMEOUT');assert.equal(settled.stdout,'');
});
test('actual status body retains exact byte bound and normal checked JSON completion',{timeout:8000},async t=>{
 const body=JSON.stringify({status:'fixture'}),server=http.createServer((_req,res)=>{res.write(body.slice(0,5));res.end(body.slice(5));});
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const record={process:session.identity(process.pid),port:server.address().port};
 assert.deepEqual(await endpoint.probeJson(record,'/status',{maxBytes:Buffer.byteLength(body)}),{status:'fixture'});
 await assert.rejects(endpoint.probeJson(record,'/status',{maxBytes:Buffer.byteLength(body)-1}),/status too large/);
});
test('transcript decoding that consumes the final inspection budget cannot return successful evidence',{timeout:6000},async()=>{
 const {runInspection}=require('../lib/process-inspection.js'),original=Buffer.prototype.toString;let decoded=false;
 try{
   Buffer.prototype.toString=function(...args){const value=original.apply(this,args);if(value==='private-slow-inspection-transcript'&&!decoded){decoded=true;block(1100);}return value;};
   const result=await runInspection(process.execPath,['-e','process.stdout.write("private-slow-inspection-transcript")'],{timeoutMs:1000});
   assert.equal(decoded,true,'fixture did not reach actual transcript decoding');assert.equal(result.error.code,'ERR_INSPECTION_TIMEOUT');assert.equal(result.stdout,'');
 }finally{Buffer.prototype.toString=original;}
});

test('shared bounded inspector accepts complete input and retains normal failed-input diagnostics',{timeout:5000},async()=>{
 const {runInspection}=require('../lib/process-inspection.js');
 const input=Buffer.from('fixture');
 const checked=await runInspection(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{timeoutMs:1500,maxBytes:input.length,maxInputBytes:input.length,input});
 assert.equal(checked.error,null);assert.equal(checked.stdout,'fixture');
 assert.throws(()=>runInspection(process.execPath,['-e','process.exit(0)'],{timeoutMs:1500,input,maxInputBytes:input.length-1}),/inspection input/);
 const failed=await runInspection(process.execPath,['-e','process.stdin.destroy();process.stderr.write("fixture error");process.exitCode=1'],{timeoutMs:1500,input,captureStderr:true});
 assert.equal(failed.error.code,1);assert.equal(failed.stderr,'fixture error');
});
