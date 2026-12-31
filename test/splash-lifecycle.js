'use strict';
// Real subprocesses and loopback-only native Splash fixtures. File markers
// control startup, drain, and exact lock-generation interleavings.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict'), crypto = require('node:crypto'), net = require('node:net');
const {spawn,execFileSync} = require('node:child_process');
const root=path.resolve(__dirname,'..'),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
function birth(pid){
  try{const text=execFileSync('ps',['-p',String(pid),'-o','stat=','-o','lstart='],{encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
    const match=/^(\S+)\s+(.+)$/.exec(text);return match&&!match[1].startsWith('Z')?match[2].trim():null;
  }catch{return null;}
}
const alive=(pid,stamp=null)=>{const found=birth(pid);return Boolean(found&&(!stamp||stamp===found));};
function child(command,args,env){
  const p=spawn(command,args,{env,stdio:['ignore','pipe','pipe']});let out='',err='',result;
  p.stdout.on('data',v=>out+=v);p.stderr.on('data',v=>err+=v);
  const done=new Promise((resolve,reject)=>{p.once('error',reject);p.once('close',(code,signal)=>{result={code,signal,out,err};resolve(result);});});
  return {p,done,result:()=>result};
}
async function until(check,message,ms=7000){
  const end=Date.now()+ms;while(Date.now()<end){const value=check();if(value)return value;await pause(20);}throw Error(message);
}
const unusedPort=()=>new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
async function fixture(body){
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-splash-lifecycle-')));
  const state=path.join(tmp,'state'),home=path.join(tmp,'home'),lib=path.join(tmp,'lib'),draft=path.join(tmp,'draft');
  for(const dir of [home,lib,draft])fs.mkdirSync(dir,{mode:0o700});
  const targets={inkling:path.join(tmp,'inkling'),qwen36:path.join(tmp,'qwen36')};
  for(const dir of Object.values(targets))fs.mkdirSync(dir);
  for(const file of fs.readdirSync(path.join(root,'lib')).filter(name=>name.endsWith('.js')))fs.copyFileSync(path.join(root,'lib',file),path.join(lib,file));
  const helper=path.join(lib,'splash-runtime.js'),native=path.join(tmp,'native.cjs'),binary=path.join(tmp,'fake-splash');
  const log=path.join(tmp,'native.jsonl'),hold=path.join(tmp,'hold-start'),allow=path.join(tmp,'allow-start'),drain=path.join(tmp,'hold-drain'),tamper=path.join(tmp,'tamper'),trickle=path.join(tmp,'trickle');
  const markers={hold,allow,drain,tamper,trickle};
  fs.writeFileSync(native,`
const fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');
const a=process.argv.slice(2),arg=k=>a[a.lastIndexOf(k)+1],target=arg('--model-dir'),loaded=arg('--model'),model=a.includes('--announce-served-name')?arg('--served-model-name'):loaded,port=Number(arg('--port'));
const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
const m=${JSON.stringify(markers)},row=event=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({pid:process.pid,stamp,model,port,event})+'\\n');
const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');
 if(req.url==='/status'&&fs.existsSync(m.trickle)){res.writeHead(200);const t=setInterval(()=>res.write(' '),100);res.on('close',()=>clearInterval(t));return;}
 if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{id:'fixture-'+process.pid,pid:process.pid,model:loaded},maximum_context_tokens:262144,memory_plan:{model:{model_name:fs.existsSync(m.tamper)?m.tamper:target}}}));
 if(req.url==='/v1/models')return res.end(JSON.stringify({data:[...new Set([model,loaded])].map(id=>({id}))}));res.end('{}');});
let pending;process.on('SIGTERM',()=>{row('term');if(fs.existsSync(m.drain)){server.close();if(!pending)pending=setInterval(()=>{},1000);return;}process.exit(0);});
row('start');const timer=setInterval(()=>{if(fs.existsSync(m.hold)&&!fs.existsSync(m.allow))return;clearInterval(timer);server.listen(port,'127.0.0.1',()=>row('ready'));},20);
`);
  fs.writeFileSync(binary,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(native)+' "$@"\n',{mode:0o755});
  const env={PATH:process.env.PATH,HOME:home,TMPDIR:tmp,LANG:'C.UTF-8'},children=new Set();
  const rows=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  const started=()=>rows().filter(row=>row.event==='start'),termed=pid=>rows().some(row=>row.pid===pid&&row.event==='term');
  const launch=(args,extra={})=>{const job=child(process.execPath,[helper,...args],{...env,...extra});children.add(job.p);return job;};
  const request=(kind,port,session=process.pid,wait=3,token=null)=>['acquire',kind,state,kind==='inkling'?'inkling-2-mini':'hauhau/qwen3.6-35b-a3b',targets[kind],draft,String(port),'1010000',String(session),binary,String(wait),...(token?['--lease-token',token]:[])];
  const lease=res=>{assert.equal(res.code,0,res.err);return JSON.parse(res.out);};
  const acquire=async(kind,port)=>lease(await launch(request(kind,port)).done);
  const release=(kind,token)=>launch(['release',kind,state,token]).done;
  const file=kind=>path.join(state,kind,'server.json'),record=kind=>JSON.parse(fs.readFileSync(file(kind),'utf8'));
  const stop=async pid=>{const row=started().find(row=>row.pid===pid);assert.ok(row?.stamp);if(alive(pid,row.stamp))process.kill(pid,'SIGTERM');await until(()=>!alive(pid,row.stamp),'fixture native did not exit');};
  try{await body({tmp,state,lib,home,helper,env,children,rows,started,termed,hold,allow,drain,tamper,trickle,request,launch,lease,acquire,release,file,record,stop});}
  finally{
    fs.rmSync(drain,{force:true});fs.writeFileSync(allow,'1');
    for(const p of children)if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM');
    for(const row of started())if(alive(row.pid,row.stamp))try{process.kill(row.pid,'SIGTERM');}catch{}
    for(const p of children)if(p.exitCode===null&&p.signalCode===null){
      try{await until(()=>p.exitCode!==null||p.signalCode!==null,'fixture helper cleanup',1500);}
      catch{p.kill('SIGKILL');await until(()=>p.exitCode!==null||p.signalCode!==null,'fixture helper did not exit after kill');}
    }
    // A deliberately orphaned mock can still append its TERM log after
    // signalling. Wait for every exact fixture birth to exit before removing
    // its directory, otherwise fs.rmSync races that final diagnostic write.
    const tracked=started();
    for(const row of tracked)if(alive(row.pid,row.stamp))try{process.kill(row.pid,'SIGTERM');}catch{}
    await until(()=>tracked.every(row=>!alive(row.pid,row.stamp)),'fixture native cleanup did not finish');
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
async function generationCase(f,stale){
  const p=await unusedPort(),kind='inkling',lock=path.join(f.state,kind,'lock');
  const before=path.join(f.tmp,'b-before'),permit=path.join(f.tmp,'allow-b'),published=path.join(f.tmp,'b-published'),empty=path.join(f.tmp,'a-empty'),finished=path.join(f.tmp,'a-finished'),lost=path.join(f.tmp,'b-lost');
  const hook=path.join(f.tmp,'generation.cjs');
  // Pause an actual contender after observing no lock but before rename.
  // The old recursive deletion creates an empty live pathname; POSIX rename
  // may replace that empty directory, then the old remover deletes the new
  // generation. Retiring the full directory never exposes this window.
  fs.writeFileSync(hook,`
const fs=require('node:fs'),path=require('node:path'),rename=fs.renameSync,rm=fs.rmSync;
const lock=${JSON.stringify(lock)},m=${JSON.stringify({before,permit,published,empty,finished,lost})};
function wait(file){const until=Date.now()+7000;while(!fs.existsSync(file)){if(Date.now()>until)throw Error('fixture generation handshake timeout '+file);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}}
if(process.env.FIXTURE_GENERATION==='B'){
 fs.renameSync=function(from,to){if(to!==lock||!path.basename(from).startsWith('.lock-'))return rename.call(this,from,to);
  fs.writeFileSync(m.before,'1');wait(m.permit);const result=rename.call(this,from,to);fs.writeFileSync(m.published,'1');wait(m.finished);
  if(!fs.existsSync(path.join(lock,'owner')))fs.writeFileSync(m.lost,'1');return result;};
}else if(process.env.FIXTURE_GENERATION==='A'){
 fs.rmSync=function(file,opts){if(file!==lock||!opts?.recursive)return rm.call(this,file,opts);
  for(const name of fs.readdirSync(lock))rm.call(this,path.join(lock,name),{recursive:true,force:true});
  fs.writeFileSync(m.empty,'1');wait(m.published);const result=rm.call(this,file,opts);fs.writeFileSync(m.finished,'1');return result;};
}
`);
  const b=f.launch(f.request(kind,p),{NODE_OPTIONS:'--require='+hook,FIXTURE_GENERATION:'B'});
  await until(()=>fs.existsSync(before),'contender did not observe absent lock');
  if(stale){fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'owner'),JSON.stringify({pid:2147483647,stamp:'dead',token:'stale-generation'}));}
  const a=f.launch(f.request(kind,p),{NODE_OPTIONS:'--require='+hook,FIXTURE_GENERATION:'A'});
  await until(()=>fs.existsSync(empty)||a.result(),'old owner did not release or retire lock');
  fs.writeFileSync(permit,'1');
  const first=await a.done;fs.writeFileSync(finished,'1');
  const second=await b.done;
  assert.equal(fs.existsSync(lost),false,'old lock remover deleted a newer generation');
  const la=f.lease(first),lb=f.lease(second);
  assert.equal(f.started().length,1);assert.deepEqual(new Set(f.record(kind).leases.map(l=>l.token)),new Set([la.lease,lb.lease]));
  const releases=await Promise.all([f.release(kind,la.lease),f.release(kind,lb.lease)]);for(const r of releases)assert.equal(r.code,0,r.err);
}
const cases={
 'release-generation-race':f=>generationCase(f,false),
 'stale-generation-race':f=>generationCase(f,true),
 'unverifiable-stale-owner':async f=>{
  const other=child(process.execPath,['-e','setInterval(()=>{},1000)'],f.env);f.children.add(other.p);
  const lock=path.join(f.state,'inkling','lock');fs.mkdirSync(lock,{recursive:true});
  const bytes=JSON.stringify({pid:other.p.pid,stamp:'wrong-birth',token:'legacy-owner'});fs.writeFileSync(path.join(lock,'owner'),bytes);
  const refused=await f.launch(f.request('inkling',await unusedPort())).done;
  assert.notEqual(refused.code,0,'live unverifiable owner was reaped');assert.match(refused.err,/identity cannot be verified/);
  assert.equal(fs.readFileSync(path.join(lock,'owner'),'utf8'),bytes);assert.equal(f.started().length,0);assert.equal(alive(other.p.pid),true);
 },
 'native-exit-live-leases':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),b=await f.acquire('inkling',p),r=f.record('inkling'),bytes=fs.readFileSync(f.file('inkling'),'utf8');
  await f.stop(r.process.pid);
  const no=await f.launch(f.request('inkling',p)).done;assert.notEqual(no.code,0,'native exit discarded active leases');
  assert.match(no.err,/live lease/);assert.equal(fs.readFileSync(f.file('inkling'),'utf8'),bytes);assert.equal(f.started().length,1);
  assert.equal((await f.release('inkling',a.lease)).code,0);assert.equal((await f.release('inkling',b.lease)).code,0);
  const next=await f.acquire('inkling',p);assert.equal(f.started().length,2);assert.equal((await f.release('inkling',next.lease)).code,0);
 },
 'nonlast-identity-change':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),b=await f.acquire('inkling',p),r=f.record('inkling'),bytes=fs.readFileSync(f.file('inkling'),'utf8');
  fs.writeFileSync(f.tamper,'1');
  const no=await f.release('inkling',a.lease);assert.notEqual(no.code,0,'non-last release rewrote a changed native binding');assert.match(no.err,/identity (?:changed|cannot be verified)/);
  assert.equal(fs.readFileSync(f.file('inkling'),'utf8'),bytes);assert.equal(alive(r.process.pid),true);fs.rmSync(f.tamper);
  assert.equal((await f.release('inkling',a.lease)).code,0);assert.equal((await f.release('inkling',b.lease)).code,0);
 },
 'drain-retry':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),r=f.record('inkling');fs.writeFileSync(f.drain,'1');
  const started=Date.now(),first=await f.release('inkling',a.lease);assert.notEqual(first.code,0);assert.match(first.err,/still draining/);assert.ok(Date.now()-started>=10000);
  assert.equal(alive(r.process.pid),true);assert.equal(f.termed(r.process.pid),true);
  const original=fs.readFileSync(f.file('inkling'),'utf8'),pending=JSON.parse(original);assert.equal(pending.phase,'draining');assert.equal(pending.drain.stopped,false);assert.deepEqual(pending.leases,[]);
  pending.drain.stopped=true;fs.writeFileSync(f.file('inkling'),JSON.stringify(pending));
  const wrong=await f.release('inkling',a.lease);assert.notEqual(wrong.code,0);assert.match(wrong.err,/identity cannot be verified/);assert.equal(alive(r.process.pid),true);
  fs.writeFileSync(f.file('inkling'),original);fs.rmSync(f.drain);
  const retry=await f.release('inkling',a.lease);assert.equal(retry.code,0,retry.err);assert.equal(alive(r.process.pid),false);assert.equal(fs.existsSync(f.file('inkling')),false);
 },
 'drain-helper-crash':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),r=f.record('inkling');fs.writeFileSync(f.drain,'1');
  const closing=f.launch(['release','inkling',f.state,a.lease]);await until(()=>f.termed(r.process.pid),'native did not begin drain');
  closing.p.kill('SIGKILL');assert.equal((await closing.done).signal,'SIGKILL');fs.rmSync(f.drain);
  const lock=path.join(f.state,'inkling','lock'),owner=JSON.parse(fs.readFileSync(path.join(lock,'owner'),'utf8'));
  const marker=path.join(lock,'reclaim-'+owner.token);fs.writeFileSync(marker,JSON.stringify({pid:2147483647,stamp:'dead',token:crypto.randomUUID()}));
  const refused=await f.release('inkling',a.lease);assert.notEqual(refused.code,0);assert.match(refused.err,/interrupted Splash lock recovery at/);assert.equal(alive(r.process.pid),true);
  fs.rmSync(marker);
  const retry=await f.release('inkling',a.lease);assert.equal(retry.code,0,retry.err);assert.equal(alive(r.process.pid),false);assert.equal(fs.existsSync(f.file('inkling')),false);
 },
 'recover-drain-by-acquire':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),old=f.record('inkling');fs.writeFileSync(f.drain,'1');
  const closing=f.launch(['release','inkling',f.state,a.lease]);await until(()=>f.termed(old.process.pid),'native did not enter drain');
  closing.p.kill('SIGKILL');assert.equal((await closing.done).signal,'SIGKILL');
  const pending=f.record('inkling');assert.equal(pending.phase,'draining');assert.equal(pending.drain.token,a.lease);
  // An observer of another generation cannot block this exact safe owner.
  fs.writeFileSync(path.join(f.state,'inkling','lock','reclaim-'+crypto.randomUUID()),JSON.stringify({pid:2147483647,stamp:'dead',token:crypto.randomUUID()}));
  assert.equal((await f.release('inkling',crypto.randomUUID())).code,0);assert.deepEqual(f.record('inkling'),pending);
  fs.rmSync(f.drain);
  const [b,c]=await Promise.all([f.acquire('inkling',p),f.acquire('inkling',p)]),next=f.record('inkling');
  assert.notEqual(next.process.pid,old.process.pid);assert.equal(alive(old.process.pid),false);
  assert.deepEqual(new Set(next.leases.map(l=>l.token)),new Set([b.lease,c.lease]));
  assert.equal((await f.release('inkling',a.lease)).code,0);assert.equal(alive(next.process.pid),true);
  for(const lease of [b,c])assert.equal((await f.release('inkling',lease.lease)).code,0);
 },
 'release-interrupted-startup-claim':async f=>{
  const p=await unusedPort(),token=crypto.randomUUID();fs.writeFileSync(f.hold,'1');
  const task=f.launch(f.request('inkling',p,process.pid,30,token));
  await until(()=>{
    if(!fs.existsSync(f.file('inkling'))||!f.started().length)return false;
    return [path.join(f.state,'inkling','lock','owner'),path.join(f.state,'.ports',String(p),'lock','owner')].every(file=>fs.existsSync(file)&&JSON.parse(fs.readFileSync(file,'utf8')).recoverable===true);
  },'startup did not durably register its native and exact claim');
  const r=f.record('inkling');assert.equal(r.phase,'starting');assert.equal(r.startup.token,token);
  task.p.kill('SIGKILL');assert.equal((await task.done).signal,'SIGKILL');
  assert.equal((await f.release('inkling',crypto.randomUUID())).code,0);assert.equal(alive(r.process.pid),true);
  const result=await f.release('inkling',token);assert.equal(result.code,0,result.err);
  assert.equal(alive(r.process.pid),false);assert.equal(fs.existsSync(f.file('inkling')),false);
 },
 'crash-in-unregistered-spawn':async f=>{
  const p=await unusedPort(),blocked=path.join(f.tmp,'registration-blocked'),hook=path.join(f.tmp,'registration.cjs');
  fs.writeFileSync(f.hold,'1');
  fs.writeFileSync(hook,`const fs=require('node:fs'),rename=fs.renameSync;fs.renameSync=function(from,to){if(to===${JSON.stringify(f.file('inkling'))}){fs.writeFileSync(${JSON.stringify(blocked)},'1');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);}return rename.call(this,from,to);};`);
  const task=f.launch(f.request('inkling',p,process.pid,30,crypto.randomUUID()),{NODE_OPTIONS:'--require='+hook});
  await until(()=>fs.existsSync(blocked)&&f.started().length===1,'helper did not enter the unregistered spawn window');
  const lock=path.join(f.state,'inkling','lock','owner'),bytes=fs.readFileSync(lock,'utf8');assert.equal(JSON.parse(bytes).recoverable,false);
  task.p.kill('SIGKILL');assert.equal((await task.done).signal,'SIGKILL');
  assert.equal(fs.existsSync(f.file('inkling')),false);const no=await f.launch(f.request('inkling',p)).done;
  assert.notEqual(no.code,0);assert.match(no.err,/interrupted Splash lifecycle lock/);
  assert.equal(fs.readFileSync(lock,'utf8'),bytes);assert.equal(f.started().length,1);assert.ok(alive(f.started()[0].pid,f.started()[0].stamp));
 },
 'unsafe-registration-lock':async f=>{
  const old=child(process.execPath,['-e','setInterval(()=>{},1000)'],f.env);f.children.add(old.p);const stamp=await until(()=>birth(old.p.pid),'old owner not alive');
  const lock=path.join(f.state,'inkling','lock');fs.mkdirSync(lock,{recursive:true});
  const bytes=JSON.stringify({pid:old.p.pid,stamp,token:crypto.randomUUID(),recoverable:false});fs.writeFileSync(path.join(lock,'owner'),bytes);
  old.p.kill('SIGTERM');await old.done;
  const rejected=await f.launch(f.request('inkling',await unusedPort())).done;assert.notEqual(rejected.code,0);assert.match(rejected.err,/interrupted Splash lifecycle lock/);
  assert.equal(fs.readFileSync(path.join(lock,'owner'),'utf8'),bytes);assert.equal(f.started().length,0);
 },
 'cancelled-claim-before-start':async f=>{
  const marker=path.join(f.tmp,'cancelled');fs.writeFileSync(marker,'1');
  const no=await f.launch([...f.request('inkling',await unusedPort(),process.pid,3,crypto.randomUUID()),'--cancel-file',marker]).done;
  assert.notEqual(no.code,0);assert.match(no.err,/session ended/);assert.equal(f.started().length,0);
 },
 'legacy-ready-record':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),r=f.record('inkling'),legacy={...r};
  delete legacy.phase;delete legacy.recordSeal;fs.writeFileSync(f.file('inkling'),JSON.stringify(legacy));
  const b=await f.acquire('inkling',p);assert.equal(f.record('inkling').process.pid,r.process.pid);assert.equal(f.record('inkling').phase,'ready');
  assert.equal(f.record('inkling').leases.length,2);assert.equal((await f.release('inkling',a.lease)).code,0);assert.equal((await f.release('inkling',b.lease)).code,0);
 },
 'concurrent-stale-acquire-release':async f=>{
  const p=await unusedPort(),kind='inkling',lock=path.join(f.state,kind,'lock');
  for(const mode of ['ownerless','dead-owner']){
    fs.mkdirSync(lock,{recursive:true});
    if(mode==='dead-owner')fs.writeFileSync(path.join(lock,'owner'),JSON.stringify({pid:2147483647,stamp:'dead',token:'old'}));
    const old=new Date(Date.now()-20000);fs.utimesSync(lock,old,old);
    const prior=f.started().length,leases=await Promise.all(Array.from({length:4},()=>f.acquire(kind,p))),r=f.record(kind);
    assert.equal(f.started().length,prior+1);assert.deepEqual(new Set(r.leases.map(l=>l.token)),new Set(leases.map(l=>l.lease)));
    const released=await Promise.all(leases.map(l=>f.release(kind,l.lease)));for(const result of released)assert.equal(result.code,0,result.err);
    assert.equal(f.rows().filter(row=>row.pid===r.process.pid&&row.event==='term').length,1);
    assert.equal(alive(r.process.pid),false);assert.equal(fs.existsSync(f.file(kind)),false);assert.equal(fs.existsSync(lock),false);
  }
 },
 'independent-ports':async f=>{
  const aPort=await unusedPort();let bPort;do{bPort=await unusedPort();}while(aPort===bPort);fs.writeFileSync(f.hold,'1');
  const a=f.launch(f.request('inkling',aPort)),b=f.launch(f.request('qwen36',bPort));
  await until(()=>f.started().length===2,'independent Splash ports were unnecessarily serialized');fs.writeFileSync(f.allow,'1');
  const la=f.lease(await a.done),lb=f.lease(await b.done),r=f.record('qwen36');
  assert.equal((await f.release('inkling',la.lease)).code,0);assert.equal(alive(r.process.pid),true);assert.equal((await f.release('qwen36',lb.lease)).code,0);
 },
 'port-contention':async f=>{
  const p=await unusedPort();fs.writeFileSync(f.hold,'1');
  const a=f.launch(f.request('inkling',p));await until(()=>f.started().length===1,'first native did not start');
  const b=f.launch(f.request('qwen36',p)),lock=path.join(f.state,'.ports',String(p));
  await until(()=>f.started().length>1||fs.existsSync(lock)&&fs.readdirSync(lock).some(name=>name.startsWith('.lock-')),'contender did not reach native port');
  const premature=f.started().length;fs.writeFileSync(f.allow,'1');const ar=await a.done,br=await b.done;
  assert.equal(premature,1,'two kinds attempted to bind the same idle port');const la=f.lease(ar);
  assert.notEqual(br.code,0);assert.match(br.err,/port.*(owned|unmanaged|registered)/);assert.equal((await f.release('inkling',la.lease)).code,0);
  const lb=await f.acquire('qwen36',p);assert.equal((await f.release('qwen36',lb.lease)).code,0);
 },
 'port-reservation-after-exit':async f=>{
  const p=await unusedPort(),a=await f.acquire('inkling',p),r=f.record('inkling');await f.stop(r.process.pid);
  const no=await f.launch(f.request('qwen36',p)).done;assert.notEqual(no.code,0,'another kind stole a live lease port');assert.match(no.err,/port.*(owned|registered)/);
  assert.equal(f.started().length,1);assert.equal((await f.release('inkling',a.lease)).code,0);
  const next=await f.acquire('qwen36',p);assert.equal((await f.release('qwen36',next.lease)).code,0);
 },
 'foreign-session':async f=>{
  const other=child(process.execPath,['-e','setInterval(()=>{},1000)'],f.env);f.children.add(other.p);
  const no=await f.launch(f.request('inkling',await unusedPort(),other.p.pid)).done;assert.notEqual(no.code,0,'foreign PID minted a lease');assert.match(no.err,/parent ownership/);
  assert.equal(f.started().length,0);assert.equal(alive(other.p.pid),true);
 },
 'publication-failure':async f=>{
  const p=await unusedPort();fs.writeFileSync(f.hold,'1');const task=f.launch(f.request('inkling',p));await until(()=>f.started().length===1,'native did not start');
  task.p.stdout.destroy();fs.writeFileSync(f.allow,'1');const result=await task.done;assert.notEqual(result.code,0);
  assert.equal(fs.existsSync(f.file('inkling')),false,'closed output retained a committed lease');assert.ok(f.started().every(r=>!alive(r.pid,r.stamp)));
  const a=await f.acquire('inkling',p),r=f.record('inkling'),second=f.launch(f.request('inkling',p));
  second.p.stdout.destroy();assert.notEqual((await second.done).code,0);
  assert.deepEqual(f.record('inkling').leases.map(l=>l.token),[a.lease]);assert.equal(alive(r.process.pid),true);assert.equal((await f.release('inkling',a.lease)).code,0);
 },
 'bounded-status-probe':async f=>{
  fs.writeFileSync(f.trickle,'1');const task=f.launch(f.request('inkling',await unusedPort(),process.pid,2));
  await until(()=>task.result(),'trickling status bypassed startup deadline',8000);
  const result=await task.done;assert.notEqual(result.code,0);assert.match(result.err,/startup timed out/);
  assert.ok(f.started().length===1);assert.ok(f.started().every(r=>!alive(r.pid,r.stamp)));
 },
};
(async()=>{
 let failed=0;const selected=process.argv.slice(2);
 for(const [name,body] of Object.entries(cases)){if(selected.length&&!selected.includes(name))continue;try{await fixture(body);console.log('ok Splash lifecycle - '+name);}catch(error){failed++;console.error('not ok Splash lifecycle - '+name+'\n'+error.stack);}}
 if(failed)process.exitCode=1;else console.log('PASS Splash lifecycle');
})().catch(error=>{console.error(error);process.exitCode=1;});
