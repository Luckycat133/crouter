'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {once}=require('node:events'),{execFileSync}=require('node:child_process');
const {lsofPaths}=require('../lib/local-endpoint.js');
const {identity,alive,sameBirth}=require('../lib/session-process.js');
const {peerOwnerEvidence,createPeerAdmission,ownsLocalPeer,MAX_CONCURRENT_INSPECTIONS,MAX_LIVE_ADMISSIONS,ADMISSION_TIMEOUT_MS}=require('../lib/gateway-local-peer.js');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const barrier=()=>{let release;const promise=new Promise(resolve=>release=resolve);return {promise,release};};
async function until(check,message){const end=Date.now()+5000;while(!check()){assert.ok(Date.now()<end,message);await pause(5);}}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const exact='n127.0.0.1:11439->127.0.0.1:54321';
test('external owner evidence is the exact reverse tuple and one current uid, including mapped loopback',()=>{
 const evidence=rows=>peerOwnerEvidence(rows,42,11439,54321);
 assert.equal(evidence('p123\nu42\n'+exact),true);
 assert.equal(evidence('p123\nu42\nn[::ffff:127.0.0.1]:11439->[::ffff:7f00:1]:54321 (ESTABLISHED)'),true);
 assert.equal(evidence('p123\nu43\n'+exact),false);
 assert.equal(evidence('p123\n'+exact),false);
 assert.equal(evidence('p123\nu42\nu43\n'+exact),false);
 assert.equal(evidence('p123\nu42\n'+exact+'\np456\nu42\n'+exact),false);
 assert.equal(evidence('p123\nu42\n'+exact+'\np456\nu43\n'+exact),false);
 assert.equal(evidence('pbad\nu42\n'+exact),false);
 assert.equal(evidence('p123\nu42\nn127.0.0.1:54321->127.0.0.1:11439'), 'pending');
 assert.equal(evidence('p123\nu42\nn127.0.0.1:11439->127.0.0.1:543210'), 'pending');
 assert.equal(evidence('p123\nu42\nn127.0.0.2:11439->127.0.0.1:54321'), 'pending');
 assert.equal(evidence('p123\nu42\nn*:11439'), 'pending');
});
test('bounded FIFO rejects excess work, never starts a cancelled queued inspection and disposes a late active result',async()=>{
 assert.equal(MAX_CONCURRENT_INSPECTIONS,4);assert.equal(MAX_LIVE_ADMISSIONS,64);assert.equal(ADMISSION_TIMEOUT_MS,1025);
 const pool=createPeerAdmission({concurrency:1,capacity:3,timeoutMs:2000}),first=barrier(),started=barrier(),a=new AbortController(),b=new AbortController();let destroyed=0;const order=[];
 const A=pool.submit(async()=>{order.push('a');started.release();await first.promise;return {kind:'peer',peer:{destroy:()=>destroyed++}};},a.signal);
 const B=pool.submit(async()=>{order.push('b');return {kind:'verified'};},b.signal);
 const C=pool.submit(async()=>{order.push('c');return {kind:'verified'};});
 await started.promise;assert.deepEqual(pool.counts(),{active:1,queued:2,live:3});
 const overload=await pool.submit(async()=>{throw Error('overflow must not start');});assert.deepEqual(overload,{kind:'unverified',reason:'capacity'});
 b.abort();assert.deepEqual(await B,{kind:'cancelled'});assert.deepEqual(pool.counts(),{active:1,queued:1,live:2});
 const D=pool.submit(async()=>{order.push('d');return {kind:'verified'};});
 a.abort();assert.deepEqual(await A,{kind:'cancelled'});
 assert.deepEqual(pool.counts(),{active:1,queued:2,live:3});assert.deepEqual(order,['a']);
 first.release();assert.deepEqual(await C,{kind:'verified'});assert.deepEqual(await D,{kind:'verified'});
 await until(()=>pool.counts().live===0,'physical admissions were not reclaimed');assert.equal(destroyed,1);assert.deepEqual(order,['a','c','d']);
});
test('queue residence consumes the same deadline and an abandoned active worker cannot lend its slot early',{timeout:5000},async()=>{
 const pool=createPeerAdmission({concurrency:1,capacity:2,timeoutMs:120}),held=barrier(),started=barrier();let lateDestroyed=false,queuedRan=false;
 const a=pool.submit(async()=>{started.release();await held.promise;return {kind:'peer',peer:{destroy(){lateDestroyed=true;}}};});
 const b=pool.submit(async()=>{queuedRan=true;return {kind:'verified'};});await started.promise;
 assert.deepEqual(await a,{kind:'unverified',reason:'deadline'});assert.deepEqual(await b,{kind:'unverified',reason:'deadline'});
 assert.equal(queuedRan,false);assert.deepEqual(pool.counts(),{active:1,queued:0,live:1});held.release();
 await until(()=>pool.counts().live===0,'late actual inspection did not release its physical permit');assert.equal(lateDestroyed,true);
 assert.deepEqual(await pool.submit(async()=>({kind:'verified'})),{kind:'verified'});
});
async function socketFixture(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gateway-fresh-peer-'))),server=net.createServer(),sockets=[];
 server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;
 t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
 async function connect(){const accepted=once(server,'connection'),peer=net.createConnection({host:'127.0.0.1',port});await once(peer,'connect');const [far]=await accepted;sockets.push(peer,far);return peer;}
 return {dir,port,connect};
}
test('each real new socket obtains its own fresh system lsof inspection',{timeout:10000},async t=>{
 const f=await socketFixture(t),bin=path.join(f.dir,'bin'),log=path.join(f.dir,'calls');fs.mkdirSync(bin);
 const actual=execFileSync('/bin/sh',['-c','command -v lsof'],{encoding:'utf8'}).trim();assert.ok(path.isAbsolute(actual));
 fs.writeFileSync(path.join(bin,'lsof'),`#!/bin/sh\nprintf 'check\\n' >> ${quote(log)}\nexec ${quote(actual)} "$@"\n`,{mode:0o700});const old=process.env.PATH;process.env.PATH=bin+path.delimiter+old;
 try{const first=await f.connect();assert.equal(await ownsLocalPeer(first,f.port),true);const before=fs.readFileSync(log,'utf8').trim().split('\n').length;const second=await f.connect();assert.equal(await ownsLocalPeer(second,f.port),true);assert.ok(fs.readFileSync(log,'utf8').trim().split('\n').length>before);}
 finally{process.env.PATH=old;}
});
test('a missing PATH command falls back to the stock lsof without weakening an actual failed inspection',{timeout:10000},async t=>{
 const stock=lsofPaths(process.platform).filter(p=>path.isAbsolute(p));if(!stock.length){t.skip('stock system lsof path not present');return;}
 const f=await socketFixture(t),bin=path.join(f.dir,'bin');fs.mkdirSync(bin);const old=process.env.PATH;process.env.PATH=bin;
 try{
  const first=await f.connect();assert.equal(await ownsLocalPeer(first,f.port),true);
  fs.writeFileSync(path.join(bin,'lsof'),'#!/bin/sh\nexit 1\n',{mode:0o700});const second=await f.connect();assert.equal(await ownsLocalPeer(second,f.port),false,'a failed inspector was silently bypassed');
 }finally{process.env.PATH=old;}
});
test('a synthetic inspector that ignores TERM cannot retain the bounded verification slot',{timeout:10000},async t=>{
 const f=await socketFixture(t),bin=path.join(f.dir,'bin'),pids=path.join(f.dir,'inspector-pids');fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,'lsof'),`#!${process.execPath}\nconst fs=require('node:fs'),{execFileSync}=require('node:child_process');const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();fs.appendFileSync(${JSON.stringify(pids)},JSON.stringify({pid:process.pid,stamp})+'\\n');process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`,{mode:0o700});const old=process.env.PATH;process.env.PATH=bin+path.delimiter+old;
 const records=()=>fs.existsSync(pids)?fs.readFileSync(pids,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
 const live=record=>{const found=identity(record.pid);return alive(found)&&sameBirth(record,found);};
 try{const peer=await f.connect(),start=Date.now();assert.equal(await ownsLocalPeer(peer,f.port),false);assert.ok(Date.now()-start<1800,'inspection deadline or cancellation left the caller waiting');const launched=records();assert.ok(launched.length>=1);
  await until(()=>launched.every(record=>!live(record)),'synthetic blocked inspector was not reaped');
 }finally{
  // Clean only exact children logged by this private synthetic executable,
  // even when a red test intentionally observes a leaked inspector.
  process.env.PATH=old;for(const record of records())if(live(record))try{process.kill(record.pid,'SIGKILL');}catch{}
  await until(()=>records().every(record=>!live(record)),'synthetic inspector cleanup');
 }
 assert.equal(await ownsLocalPeer(await f.connect(),f.port),true,'next legitimate inspection lost its physical slot');
});
test('wall clock deadline is authoritative even before a delayed timer callback runs',async()=>{
 const pool=createPeerAdmission({concurrency:1,capacity:1,timeoutMs:40});let disposed=false;
 const result=await pool.submit(()=>{
  // The event loop cannot deliver its timer during this synchronous private
  // fixture. A fulfilled promise must not turn an elapsed permit into HTTP.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,80);
  return {kind:'peer',peer:{destroy(){disposed=true;}}};
 });
 assert.deepEqual(result,{kind:'unverified',reason:'deadline'});assert.equal(disposed,true);
 await until(()=>pool.counts().live===0,'elapsed inspection did not release its physical slot');
});
