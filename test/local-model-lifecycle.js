'use strict';
// Process/HTTP fixtures only. Each case owns its native/adapter children,
// uses temporary private state, and gates startup/drain through file markers.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const net = require('node:net'), http=require('node:http'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const {spawn,execFileSync} = require('node:child_process');
const root = path.resolve(__dirname,'..');
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
const quote = value => "'" + value.replaceAll("'","'\\''") + "'";
const availablePort = () => new Promise((resolve,reject) => {
  const socket = net.createServer(); socket.once('error',reject);
  socket.listen(0,'127.0.0.1',() => {const port=socket.address().port;socket.close(()=>resolve(port));});
});
function birth(pid) {
  try{
    const text=execFileSync('ps',['-p',String(pid),'-o','stat=','-o','lstart='],{encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();
    const match=/^(\S+)\s+(.+)$/.exec(text);return match&&!match[1].startsWith('Z')?match[2].trim():null;
  }catch{return null;}
}
function alive(pid,expected=null) {const stamp=birth(pid);return Boolean(stamp&&(!expected||stamp===expected));}
async function until(check,message,ms=5000) {
  const end = Date.now()+ms;
  while (Date.now()<end) {const value=check();if(value)return value;await pause(20);}
  throw new Error(message);
}
function child(command,args,options={}) {
  const p=spawn(command,args,{stdio:['pipe','pipe','pipe'],...options});
  let out='',err='';
  p.stdout.on('data',chunk=>out+=chunk);p.stderr.on('data',chunk=>err+=chunk);
  return {p,done:new Promise((resolve,reject)=>{p.once('error',reject);p.once('close',(code,signal)=>resolve({code,signal,out,err}));})};
}
async function fixture(body) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-lease-lifecycle-'));
  const home=path.join(tmp,'home'), lib=path.join(tmp,'lib'), state=path.join(tmp,'state'), source=path.join(tmp,'model');
  for(const dir of [home,lib,source])fs.mkdirSync(dir,{mode:0o700});
  // Copy runtime dependencies but replace only the actual inference adapter.
  for(const file of fs.readdirSync(path.join(root,'lib')).filter(f=>f.endsWith('.js')))fs.copyFileSync(path.join(root,'lib',file),path.join(lib,file));
  const helper=path.join(lib,'local-model-runtime.js'), native=path.join(tmp,'native.cjs'), binary=path.join(tmp,'fake-native');
  const log=path.join(tmp,'processes.jsonl'), hold=path.join(tmp,'hold-start'), ready=path.join(tmp,'allow-start'), drain=path.join(tmp,'hold-drain');
  const holdAdapter=path.join(tmp,'hold-adapter'),readyAdapter=path.join(tmp,'allow-adapter'),trickle=path.join(tmp,'trickle-status');
  const legacyAdapter=path.join(tmp,'legacy-adapter'),detachAdapter=path.join(tmp,'detach-adapter'),restoreAdapter=path.join(tmp,'restore-adapter');
  const children=new Set();
  const nativeText=`const fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();const a=process.argv.slice(2),arg=k=>a[a.lastIndexOf(k)+1],source=arg('--model'),port=Number(arg('--port'));
  const log=${JSON.stringify(log)},hold=${JSON.stringify(hold)},ready=${JSON.stringify(ready)},drain=${JSON.stringify(drain)};
  const row=event=>fs.appendFileSync(log,JSON.stringify({pid:process.pid,stamp,kind:'native',port,event})+'\\n');
  const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/v1/models'&&fs.existsSync(${JSON.stringify(trickle)})){res.writeHead(200);const timer=setInterval(()=>res.write(' '),100);res.on('close',()=>clearInterval(timer));return;}if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:source}]}));if(req.url==='/health')return res.end(JSON.stringify({status:'healthy',model_ready:true,loaded_model:source,effective_context_limit:8192}));res.end('{}');});
  let pending;process.on('SIGTERM',()=>{row('term');if(fs.existsSync(drain)){server.close();if(!pending)pending=setInterval(()=>{},1000);return;}process.exit(0);});
  row('start');const timer=setInterval(()=>{if(fs.existsSync(hold)&&!fs.existsSync(ready))return;clearInterval(timer);server.listen(port,'127.0.0.1',()=>row('ready'));},20);`;
  fs.writeFileSync(native,nativeText);
  fs.writeFileSync(binary,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(native)+' "$@"\n',{mode:0o755});
  fs.writeFileSync(path.join(lib,'anthropic-openai-proxy.mjs'),`import fs from 'node:fs';import http from 'node:http';import {execFileSync} from 'node:child_process';const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();const e=process.env,port=Number(e.MLX_PROXY_PORT);const row=event=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({pid:process.pid,stamp,kind:'adapter',port,event})+'\\n');row('start');const server=http.createServer((req,res)=>res.end(JSON.stringify({service:'crouter-mlx-anthropic-adapter',model:e.MLX_MODEL,upstream:e.MLX_UPSTREAM_HOST+':'+e.MLX_UPSTREAM_PORT,upstream_model:e.MLX_UPSTREAM_MODEL,inherit_defaults:true,...(process.argv.includes('--registered-runtime')&&e.CROUTER_REGISTERED_LOCAL_RUNTIME&&(!fs.existsSync(${JSON.stringify(legacyAdapter)})||fs.readFileSync(${JSON.stringify(legacyAdapter)},'utf8')!==String(process.pid))?{registered_native_binding:1}:{})})));const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(holdAdapter)})&&!fs.existsSync(${JSON.stringify(readyAdapter)}))return;clearInterval(timer);server.listen(port,'127.0.0.1',()=>row('ready'));},20);let down=false,closing=false;setInterval(()=>{if(!closing&&fs.existsSync(${JSON.stringify(detachAdapter)})){closing=true;server.closeAllConnections();server.close(()=>{down=true;row('detached');});}if(down&&fs.existsSync(${JSON.stringify(restoreAdapter)})){down=false;fs.rmSync(${JSON.stringify(detachAdapter)},{force:true});server.listen(port,'127.0.0.1',()=>{closing=false;row('restored');});}},20);process.on('SIGTERM',()=>{row('term');process.exit(0);});`);
  // Native launch is intentionally delayed until allow-start when requested.
  const env={PATH:process.env.PATH,HOME:home,LANG:'C.UTF-8',TMPDIR:tmp};
  const rows=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  const starts=kind=>rows().filter(row=>row.kind===kind&&row.event==='start');
  const hasTerm=pid=>rows().some(row=>row.pid===pid&&row.event==='term');
  const launch=(args,input,parent=process.pid,token=undefined,extra={})=>{
    const task=child(process.execPath,[helper,...(args[0]==='acquire'?[...args,String(parent),...(token?[token]:[])]:args)],{env:{...env,...extra}});
    children.add(task.p);task.p.stdin.end(input===undefined?'':JSON.stringify(input));return task;
  };
  const make=async(id,nativePort=undefined,adapterPort=undefined)=>{
    nativePort=nativePort??await availablePort();
    do {adapterPort=adapterPort??await availablePort();if(adapterPort===nativePort)adapterPort=undefined;} while(!adapterPort);
    return {schema:1,provider:'mlx-vlm',backend:'mlx-vlm',id,source,python:binary,binary,draft:null,mmproj:null,nativePort,adapterPort,contextTokens:null,maxOutputTokens:null,effort:null,extraArgs:[],profileSha256:crypto.createHash('sha256').update(id).digest('hex')};
  };
  const recordFile=lease=>path.join(state,lease.key,'server.json');
  const record=lease=>JSON.parse(fs.readFileSync(recordFile(lease),'utf8'));
  const getLease=result=>{assert.equal(result.code,0,result.err);return JSON.parse(result.out);};
  const acquire=async p=>getLease(await launch(['acquire',state],p).done);
  const release=lease=>launch(['release',state,lease.key,lease.lease]).done;
  const stop=async pid=>{const row=rows().find(x=>x.pid===pid&&x.event==='start');assert.ok(row?.stamp);if(alive(pid,row.stamp))process.kill(pid,'SIGTERM');await until(()=>!alive(pid,row.stamp),'fixture process did not exit');};
  try {await body({tmp,home,lib,state,source,helper,env,children,hold,ready,drain,holdAdapter,readyAdapter,trickle,legacyAdapter,detachAdapter,restoreAdapter,rows,starts,hasTerm,make,recordFile,record,launch,acquire,getLease,release,stop});}
  finally{
    fs.rmSync(drain,{force:true});fs.writeFileSync(ready,'1');fs.writeFileSync(readyAdapter,'1');
    // Stop only actual fixture children and PIDs logged by this private native.
    for(const p of children)if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM');
    for(const {pid,stamp,event} of rows())if(event==='start'&&alive(pid,stamp))try{process.kill(pid,'SIGTERM');}catch{}
    for(const p of children)if(p.exitCode===null&&p.signalCode===null){try{await until(()=>p.exitCode!==null||p.signalCode!==null,'helper cleanup',1200);}catch{p.kill('SIGKILL');}}
    for(const {pid,stamp,event} of rows())if(event==='start'&&alive(pid,stamp))try{process.kill(pid,'SIGTERM');}catch{}
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
const cases={
  'foreign-adapter-health':async f=>{
    const p=await f.make('foreign-adapter'),a=await f.acquire(p),r=f.record(a),before=fs.readFileSync(f.recordFile(a));
    fs.writeFileSync(f.detachAdapter,'1');await until(()=>f.rows().some(x=>x.pid===r.adapter.pid&&x.event==='detached'),'adapter did not relinquish listener');
    let hits=0;const foreign=http.createServer((req,res)=>{hits++;res.end(JSON.stringify({service:'crouter-mlx-anthropic-adapter',model:p.id,upstream:'127.0.0.1:'+p.nativePort,upstream_model:p.source,inherit_defaults:true,registered_native_binding:1}));});
    await new Promise(resolve=>foreign.listen(p.adapterPort,'127.0.0.1',resolve));
    try{
      const no=await f.launch(['acquire',f.state],p).done;assert.notEqual(no.code,0);assert.match(no.err,/adapter identity changed/);assert.equal(hits,0);assert.deepEqual(fs.readFileSync(f.recordFile(a)),before);
      const release=await f.release(a);assert.notEqual(release.code,0);assert.equal(hits,0);assert.equal(alive(r.adapter.pid),true);assert.equal(alive(r.native.pid),true);
    }finally{foreign.closeAllConnections();await new Promise(resolve=>foreign.close(resolve));}
    fs.writeFileSync(f.restoreAdapter,'1');await until(()=>f.rows().some(x=>x.pid===r.adapter.pid&&x.event==='restored'),'adapter did not restore listener');
    assert.equal((await f.release(a)).code,0);
  },
  'legacy-adapter-lease-compatibility':async f=>{
    const p=await f.make('legacy-adapter'),a=await f.acquire(p),r=f.record(a),before=fs.readFileSync(f.recordFile(a));fs.writeFileSync(f.legacyAdapter,String(r.adapter.pid));
    const no=await f.launch(['acquire',f.state],p).done;assert.notEqual(no.code,0);assert.match(no.err,/predates native ownership checks/);assert.deepEqual(fs.readFileSync(f.recordFile(a)),before);assert.equal(alive(r.adapter.pid),true);
    // Existing prior-version sessions can release normally. No new lease is
    // minted on an adapter that cannot enforce exact native peer ownership.
    assert.equal((await f.release(a)).code,0);assert.equal(alive(r.native.pid),false);assert.equal(alive(r.adapter.pid),false);
    const b=await f.acquire(p);assert.notEqual(f.record(b).adapter.pid,r.adapter.pid);assert.equal((await f.release(b)).code,0);
    // An earlier session may have crashed before release. A verified old
    // adapter with no live owners can be drained and replaced, not stranded.
    const owner=child(process.execPath,['-e',`
      const {spawnSync}=require('node:child_process');const result=spawnSync(process.execPath,[process.argv[1],'acquire',process.argv[2],String(process.pid)],{input:process.argv[3],encoding:'utf8'});
      process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exitCode=result.status;
    `,f.helper,f.state,JSON.stringify(p)],{env:f.env});owner.p.stdin.end();f.children.add(owner.p);
    const stale=f.getLease(await owner.done),old=f.record(stale);fs.writeFileSync(f.legacyAdapter,String(old.adapter.pid));
    const upgraded=await f.acquire(p),next=f.record(upgraded);assert.notEqual(next.adapter.pid,old.adapter.pid);assert.equal(alive(old.adapter.pid),false);assert.equal(alive(old.native.pid),false);
    assert.deepEqual(next.leases.map(l=>l.token),[upgraded.lease]);assert.equal((await f.release(upgraded)).code,0);
  },
  'adapter-exit':async f=>{
    const p=await f.make('adapter-exit'), a=await f.acquire(p), r=f.record(a);
    await f.stop(r.adapter.pid);
    const result=await f.release(a);assert.equal(result.code,0,result.err);
    assert.equal(alive(r.native.pid),false);assert.equal(fs.existsSync(f.recordFile(a)),false);
  },
  'live-leases-after-exit':async f=>{
    const p=await f.make('live-leases'), a=await f.acquire(p), b=await f.acquire(p), r=f.record(a), bytes=fs.readFileSync(f.recordFile(a),'utf8');
    await f.stop(r.native.pid);
    const result=await f.launch(['acquire',f.state],p).done;
    assert.notEqual(result.code,0,'replacement while live leases exist');
    assert.match(result.err,/live lease/);assert.equal(fs.readFileSync(f.recordFile(a),'utf8'),bytes);
    assert.equal(f.starts('native').length,1);assert.equal(alive(r.adapter.pid),true);
    assert.equal((await f.release(a)).code,0);assert.equal(alive(r.adapter.pid),true);
    assert.equal((await f.release(b)).code,0);assert.equal(alive(r.adapter.pid),false);
    const c=await f.acquire(p);assert.notEqual(f.record(c).native.pid,r.native.pid);assert.equal((await f.release(c)).code,0);
  },
  'drain-retry':async f=>{
    const p=await f.make('drain-retry'), a=await f.acquire(p), r=f.record(a);
    fs.writeFileSync(f.drain,'1');
    const start=Date.now(),first=await f.release(a);assert.notEqual(first.code,0);assert.match(first.err,/still draining/);
    assert.ok(Date.now()-start>=10000,'graceful drain budget was shortened');
    assert.equal(alive(r.adapter.pid),false);assert.equal(alive(r.native.pid),true);assert.equal(f.hasTerm(r.native.pid),true);
    const file=f.recordFile(a),original=fs.readFileSync(file,'utf8'),pending=JSON.parse(original);
    assert.equal(pending.phase,'draining');assert.equal(pending.drain.adapterStopped,true);assert.equal(pending.drain.nativeStopped,false);
    pending.drain.nativeStopped=true;fs.writeFileSync(file,JSON.stringify(pending));
    const wrong=await f.release(a);assert.notEqual(wrong.code,0);assert.match(wrong.err,/binding or process identity changed/);
    assert.equal(alive(r.native.pid),true);fs.writeFileSync(file,original);
    fs.rmSync(f.drain);
    const retry=await f.release(a);assert.equal(retry.code,0,retry.err);
    assert.equal(alive(r.native.pid),false);assert.equal(fs.existsSync(f.recordFile(a)),false);
  },
  'drain-helper-crash':async f=>{
    const p=await f.make('drain-crash'), a=await f.acquire(p), r=f.record(a);
    fs.writeFileSync(f.drain,'1');const release=f.launch(['release',f.state,a.key,a.lease]);
    await until(()=>f.hasTerm(r.native.pid),'native never entered drain');
    release.p.kill('SIGKILL');assert.equal((await release.done).signal,'SIGKILL');
    fs.rmSync(f.drain);
    const retry=await f.release(a);assert.equal(retry.code,0,retry.err);
    assert.equal(alive(r.native.pid),false);assert.equal(fs.existsSync(f.recordFile(a)),false);
  },
  'port-contention':async f=>{
    const a=await f.make('port-first'), b=await f.make('port-second',a.nativePort);
    fs.writeFileSync(f.hold,'1');const first=f.launch(['acquire',f.state],a);
    await until(()=>f.starts('native').length===1,'first native did not start');
    const second=f.launch(['acquire',f.state],b);
    // The second command is a real concurrent helper while the first native
    // cannot bind yet. Its launch is forbidden even though the port is idle.
    const portLock=path.join(f.state,'.ports',String(a.nativePort));
    await until(()=>fs.existsSync(portLock)&&fs.readdirSync(portLock).some(name=>name.startsWith('.lock-'))||f.starts('native').length>1,'second helper never reached port contention');
    const premature=f.starts('native').length;
    fs.writeFileSync(f.ready,'1');
    const l=f.getLease(await first.done), no=await second.done;
    assert.equal(premature,1,'two native children raced for the idle port');
    assert.notEqual(no.code,0);assert.match(no.err,/port.*(owned|unmanaged|registered)/);
    assert.equal(f.starts('native').length,1);assert.equal((await f.release(l)).code,0);
    const next=await f.acquire(b);assert.equal((await f.release(next)).code,0);
  },
  'independent-ports':async f=>{
    const p=await f.make('parallel-a');let q;
    do{q=await f.make('parallel-b');}while([q.nativePort,q.adapterPort].some(port=>port===p.nativePort||port===p.adapterPort));
    fs.writeFileSync(f.hold,'1');
    const first=f.launch(['acquire',f.state],p),second=f.launch(['acquire',f.state],q);
    await until(()=>f.starts('native').length===2,'distinct ports were serialized behind the same global lock');
    fs.writeFileSync(f.ready,'1');
    const a=f.getLease(await first.done),b=f.getLease(await second.done),r=f.record(b);
    assert.notEqual(f.record(a).native.pid,r.native.pid);
    assert.equal((await f.release(a)).code,0);assert.equal(alive(r.native.pid),true);
    assert.equal((await f.release(b)).code,0);
  },
  'legacy-ready-record':async f=>{
    const p=await f.make('legacy-record'),a=await f.acquire(p),r=f.record(a);
    // This is exactly the previous schema-1 ready-record shape and seal.
    const legacy={...r};delete legacy.phase;delete legacy.recordSeal;
    const canon=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canon).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
    legacy.recordSeal=crypto.createHash('sha256').update(canon(legacy)).digest('hex');
    fs.writeFileSync(f.recordFile(a),JSON.stringify(legacy));
    const b=await f.acquire(p);assert.equal(f.record(b).native.pid,r.native.pid);
    assert.equal(f.record(b).phase,'ready');assert.equal(f.record(b).leases.length,2);
    assert.equal((await f.release(a)).code,0);assert.equal((await f.release(b)).code,0);
  },
  'port-reservation-after-exit':async f=>{
    const p=await f.make('previous-owner'), a=await f.acquire(p), r=f.record(a);
    await f.stop(r.native.pid);
    const b=await f.make('other-profile',p.nativePort), no=await f.launch(['acquire',f.state],b).done;
    assert.notEqual(no.code,0,'live lease lost its reserved native port');assert.match(no.err,/port.*(owned|registered)/);
    assert.equal(f.starts('native').length,1);assert.equal(alive(r.adapter.pid),true);
    assert.equal((await f.release(a)).code,0);
    const next=await f.acquire(b);assert.equal((await f.release(next)).code,0);
  },
  'foreign-session':async f=>{
    const other=child(process.execPath,['-e','setInterval(()=>{},1000)'],{env:f.env});other.p.stdin.end();f.children.add(other.p);
    const p=await f.make('foreign-owner'), no=await f.launch(['acquire',f.state],p,other.p.pid).done;
    assert.notEqual(no.code,0,'foreign process minted a lease');assert.match(no.err,/parent ownership/);
    assert.equal(f.starts('native').length,0);assert.equal(alive(other.p.pid),true);
  },
  'adapter-exit-live-leases':async f=>{
    const p=await f.make('adapter-live-leases'), a=await f.acquire(p), b=await f.acquire(p), r=f.record(a), bytes=fs.readFileSync(f.recordFile(a),'utf8');
    await f.stop(r.adapter.pid);
    const result=await f.launch(['acquire',f.state],p).done;assert.notEqual(result.code,0);assert.match(result.err,/live lease/);
    assert.equal(fs.readFileSync(f.recordFile(a),'utf8'),bytes);assert.equal(alive(r.native.pid),true);
    assert.equal((await f.release(a)).code,0);assert.equal(alive(r.native.pid),true);
    assert.equal((await f.release(b)).code,0);assert.equal(alive(r.native.pid),false);
  },
  'native-exits-during-adapter-start':async f=>{
    const p=await f.make('native-exits-before-ready');fs.writeFileSync(f.holdAdapter,'1');
    const task=f.launch(['acquire',f.state],p);
    await until(()=>f.starts('adapter').length===1,'adapter did not start');
    await f.stop(f.starts('native')[0].pid);fs.writeFileSync(f.readyAdapter,'1');
    const rejected=await task.done;assert.notEqual(rejected.code,0,'published a ready lease after native exit');
    assert.equal(alive(f.starts('adapter')[0].pid),false);
    const key='mlx-vlm-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
    assert.equal(fs.existsSync(path.join(f.state,key,'server.json')),false);
  },
  'stale-session-reuse':async f=>{
    const p=await f.make('stale-session');
    // This short-lived parent obtains a real lease and then exits without
    // releasing it. The next legitimate session can prune and reuse it.
    const owner=child(process.execPath,['-e',`
      const {spawnSync}=require('node:child_process');
      const r=spawnSync(process.execPath,[process.argv[1],'acquire',process.argv[2],String(process.pid)],{input:process.argv[3],encoding:'utf8'});
      process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status;
    `,f.helper,f.state,JSON.stringify(p)],{env:f.env});
    owner.p.stdin.end();f.children.add(owner.p);
    const a=f.getLease(await owner.done), original=f.record(a), b=await f.acquire(p), current=f.record(b);
    assert.equal(current.native.pid,original.native.pid);assert.equal(current.adapter.pid,original.adapter.pid);
    assert.deepEqual(current.leases.map(l=>l.token),[b.lease]);
    assert.equal((await f.release(a)).code,0);assert.equal(alive(current.native.pid),true);
    assert.equal((await f.release(b)).code,0);
  },
  'publication-failure':async f=>{
    const p=await f.make('closed-result-pipe');fs.writeFileSync(f.hold,'1');
    const task=f.launch(['acquire',f.state],p);
    await until(()=>f.starts('native').length===1,'native did not start');
    task.p.stdout.destroy();fs.writeFileSync(f.ready,'1');
    const result=await task.done;assert.notEqual(result.code,0,'closed result pipe erroneously committed a lease');
    const key='mlx-vlm-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
    assert.equal(fs.existsSync(path.join(f.state,key,'server.json')),false);
    assert.ok(f.starts('native').every(row=>!alive(row.pid)));assert.ok(f.starts('adapter').every(row=>!alive(row.pid)));
    // The same publication failure during reuse must not revoke an earlier
    // successful session's live lease or stop either shared process.
    const a=await f.acquire(p), original=f.record(a), second=f.launch(['acquire',f.state],p);
    second.p.stdout.destroy();assert.notEqual((await second.done).code,0);
    assert.deepEqual(f.record(a).leases.map(l=>l.token),[a.lease]);
    assert.equal(alive(original.native.pid),true);assert.equal(alive(original.adapter.pid),true);
    assert.equal((await f.release(a)).code,0);
  },
  'claim-without-result':async f=>{
    // Exercise the production shell hook against the real lifecycle helper.
    // A preallocated claim can be released despite an empty/truncated result.
    const p=await f.make('lost-result'), token=crypto.randomUUID();
    const a=f.getLease(await f.launch(['acquire',f.state],p,process.pid,token).done), r=f.record(a);
    assert.equal(a.lease,token);
    const session=path.join(f.tmp,'lease-session');fs.mkdirSync(session,{mode:0o700});
    fs.writeFileSync(path.join(session,'claim.json'),JSON.stringify(a));
    fs.writeFileSync(path.join(session,'result.json'),'{"key":');
    fs.writeFileSync(path.join(session,'error.log'),'fixture lost result');
    const shell=process.env.TEST_SHELL||'sh';
    const stopped=child(shell,['-c',`
      . "$1"
      ROOT_DIR=$2
      _LOCAL_MODELS_NODE=$3
      _LOCAL_MODEL_STATE=$4
      _LOCAL_MODEL_SESSION=$5
      _LOCAL_MODEL_KEY=$6
      _LOCAL_MODEL_LEASE=$7
      _LOCAL_MODEL_READY=0
      local_model_stop
    `,'fixture',path.join(root,'lib/local-models.sh'),f.tmp,process.execPath,f.state,session,a.key,a.lease],{env:f.env});
    stopped.p.stdin.end();f.children.add(stopped.p);
    const result=await stopped.done;assert.equal(result.code,0,result.err);assert.equal(alive(r.native.pid),false);assert.equal(alive(r.adapter.pid),false);
    assert.equal(fs.existsSync(f.recordFile(a)),false);assert.equal(fs.readFileSync(path.join(session,'error.log'),'utf8'),'fixture lost result');
  },
  'drain-recovery-by-acquire':async f=>{
    const p=await f.make('drain-acquire'), a=await f.acquire(p), old=f.record(a);
    fs.writeFileSync(f.drain,'1');
    const stopped=f.launch(['release',f.state,a.key,a.lease]);
    await until(()=>f.hasTerm(old.native.pid),'native never entered drain');stopped.p.kill('SIGKILL');assert.equal((await stopped.done).signal,'SIGKILL');
    const draining=f.record(a);assert.equal(draining.phase,'draining');assert.equal(draining.drain.token,a.lease);
    assert.deepEqual(draining.leases,[]);assert.equal(draining.drain.adapterStopped,true);
    const unknown=await f.release({...a,lease:crypto.randomUUID()});assert.equal(unknown.code,0);assert.deepEqual(f.record(a),draining);
    fs.rmSync(f.drain);
    // Two concurrent acquisitions recover one known drain and share exactly
    // one new registered process pair, regardless of lock winner.
    const [b,c]=await Promise.all([f.acquire(p),f.acquire(p)]), next=f.record(b);
    assert.notEqual(next.native.pid,old.native.pid);assert.equal(alive(old.native.pid),false);
    assert.deepEqual(new Set(next.leases.map(l=>l.token)),new Set([b.lease,c.lease]));
    assert.equal((await f.release(a)).code,0);assert.equal(alive(next.native.pid),true);
    assert.equal((await f.release(b)).code,0);assert.equal((await f.release(c)).code,0);
  },
  'bounded-status-probe':async f=>{
    const p=await f.make('trickling-health');fs.writeFileSync(f.trickle,'1');
    const task=f.launch(['acquire',f.state],p,process.pid,undefined,{CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS:'2'});
    let result;
    const finish=task.done.then(value=>{result=value;});
    await until(()=>result,'trickling status bypassed the existing startup deadline',7000);
    await finish;assert.notEqual(result.code,0);assert.match(result.err,/startup timed out/);
    assert.ok(f.starts('native').length===1);assert.ok(f.starts('native').every(row=>!alive(row.pid,row.stamp)));
  },
  'release-interrupted-startup-claim':async f=>{
    const p=await f.make('startup-claim'), token=crypto.randomUUID();
    fs.writeFileSync(f.hold,'1');const task=f.launch(['acquire',f.state],p,process.pid,token);
    const key='mlx-vlm-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
    const lease={key,lease:token}, file=f.recordFile(lease);
    await until(()=>{
      if(!fs.existsSync(file)||!f.starts('native').length)return false;
      const locks=[path.join(f.state,key),...([p.nativePort,p.adapterPort].map(port=>path.join(f.state,'.ports',String(port))))];
      return locks.every(dir=>{const owner=path.join(dir,'lock','owner');return fs.existsSync(owner)&&JSON.parse(fs.readFileSync(owner,'utf8')).recoverable===true;});
    },'startup did not durably register its process and claim');
    const r=f.record(lease);assert.equal(r.phase,'starting');assert.equal(r.startup.token,token);
    task.p.kill('SIGKILL');assert.equal((await task.done).signal,'SIGKILL');
    const no=await f.release({...lease,lease:crypto.randomUUID()});assert.equal(no.code,0,no.err);assert.equal(alive(r.native.pid),true);
    const result=await f.release(lease);assert.equal(result.code,0,result.err);
    assert.equal(alive(r.native.pid),false);assert.equal(fs.existsSync(file),false);
  },
  'unsafe-lock-fails-closed':async f=>{
    const p=await f.make('unknown-registration'), key='mlx-vlm-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
    const old=child(process.execPath,['-e','setInterval(()=>{},1000)'],{env:f.env});old.p.stdin.end();f.children.add(old.p);
    const stamp=execFileSync('ps',['-p',String(old.p.pid),'-o','lstart='],{encoding:'utf8',env:{...f.env,LC_ALL:'C',LANG:'C'}}).trim();
    const lock=path.join(f.state,key,'lock');fs.mkdirSync(lock,{recursive:true});
    const bytes=JSON.stringify({pid:old.p.pid,stamp,token:crypto.randomUUID(),recoverable:false});
    fs.writeFileSync(path.join(lock,'owner'),bytes);
    old.p.kill('SIGTERM');await old.done;
    const no=await f.launch(['acquire',f.state],p).done;assert.notEqual(no.code,0);
    assert.match(no.err,/interrupted local lifecycle lock/);
    assert.equal(fs.readFileSync(path.join(lock,'owner'),'utf8'),bytes);assert.equal(f.starts('native').length,0);
  },
  'cancel-lock-waiter':async f=>{
    const p=await f.make('cancel-waiter');fs.writeFileSync(f.hold,'1');
    const first=f.launch(['acquire',f.state],p);await until(()=>f.starts('native').length===1,'native did not start');
    const waiting=f.launch(['acquire',f.state],p);
    const lock=path.join(f.state,'mlx-vlm-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24));
    await until(()=>fs.readdirSync(lock).some(name=>name.startsWith('.lock-')),'waiter did not wait for lock');
    waiting.p.kill('SIGTERM');assert.notEqual((await waiting.done).code,0);
    assert.equal(f.starts('native').length,1);fs.writeFileSync(f.ready,'1');
    const a=f.getLease(await first.done);assert.equal(f.record(a).leases.length,1);
    assert.equal((await f.release(a)).code,0);
  },
};
(async()=>{
  let failures=0;const selected=process.argv.slice(2);
  for(const [name,body] of Object.entries(cases)){
    if(selected.length&&!selected.includes(name))continue;
    try{await fixture(body);console.log('ok lease lifecycle - '+name);}
    catch(e){failures++;console.error('not ok lease lifecycle - '+name+'\n'+e.stack);}
  }
  if(failures)process.exitCode=1;else console.log('PASS lease lifecycle');
})().catch(e=>{console.error(e);process.exitCode=1;});
