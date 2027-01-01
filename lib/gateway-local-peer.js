'use strict';
// Implicit external Bonsai endpoint: prove the current user's actual accepted
// TCP peer, not a port-wide cached transcript. This is intentionally NOT a
// private registered runtime lease or a fixed external process PID.
const net=require('node:net');
const {spawn}=require('node:child_process');
const {createBoundedBuffer}=require('./http-proxy-utils.js');
const {setTimeout:delay}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');
const {lsofPaths}=require('./local-endpoint.js');
const MAX_CONCURRENT_INSPECTIONS=4;
const INSPECTION_TIMEOUT_MS=500;
const INSPECTION_ATTEMPTS=2;
const RETRY_PAUSE_MS=25;
const ADMISSION_TIMEOUT_MS=INSPECTION_TIMEOUT_MS*INSPECTION_ATTEMPTS+RETRY_PAUSE_MS;
const MAX_LIVE_ADMISSIONS=64;
const MAX_INSPECTION_BYTES=64*1024;
const noop=()=>{};
const loopback=host=>/^(?:127\.0\.0\.1|::ffff:(?:127\.0\.0\.1|7f00:1)|\[::ffff:(?:127\.0\.0\.1|7f00:1)\])$/i.test(host);
const validPort=n=>Number.isInteger(n)&&n>0&&n<=65535;
const usable=socket=>Boolean(socket&&!socket.destroyed&&!socket.readableEnded&&!socket.writableEnded);
function exactSocket(socket,port){return usable(socket)&&loopback(socket.localAddress)&&loopback(socket.remoteAddress)&&socket.remotePort===port&&validPort(socket.localPort);}
function endpointMatches(value,port){
 const match=/^(127\.0\.0\.1|\[::ffff:(?:127\.0\.0\.1|7f00:1)\]|::ffff:(?:127\.0\.0\.1|7f00:1)):(\d+)$/i.exec(value);
 return Boolean(match&&Number(match[2])===port);
}
function peerOwnerEvidence(rows,uid,port,localPort){
 let pid=null,owner=null,badOwner=false,matches=0,foreign=false;
 for(const raw of rows.split('\n')){
  const line=raw.trimEnd().replace(/ \(ESTABLISHED\)$/,'');
  if(line.startsWith('p')){pid=/^p[1-9]\d*$/.test(line)?line.slice(1):null;owner=null;badOwner=false;}
  else if(line.startsWith('u')){
   const value=/^u\d+$/.test(line)?Number(line.slice(1)):null;
   if(!pid||!Number.isSafeInteger(value)||(owner!==null&&owner!==value))badOwner=true;
   owner=value;
  }else if(line.startsWith('n')){
   const [server,client,...extra]=line.slice(1).split('->');
   if(!extra.length&&server&&client&&endpointMatches(server,port)&&endpointMatches(client,localPort)){
    matches++;if(!pid||badOwner||owner!==uid)foreign=true;
   }
  }
 }
 // TCP connect may complete before the server's accept() has assigned a
 // file descriptor. No matching row is pending, not a permission or an
 // assertion that the socket belongs to another user.
 return matches===0?'pending':matches===1&&!foreign;
}
function runInspector(binary,args,signal,timeoutMs){
 return new Promise(resolve=>{
  if(signal?.aborted){resolve({error:Error('inspection cancelled'),stdout:''});return;}
  const buffer=createBoundedBuffer(MAX_INSPECTION_BYTES),deadline=performance.now()+timeoutMs;let child,timer,failure=null,done=false;
  function finish(code){
   if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',aborted);
   if(!failure&&performance.now()>=deadline)failure=Error('inspection timed out');
   const error=failure||(code===0?null:Object.assign(Error('inspection exited'),{code}));
   const stdout=error?'':buffer.take().toString('utf8');buffer.clear();resolve({error,stdout});
  }
  function terminate(error){
   if(done)return;failure??=error;buffer.clear();
   // execFile's AbortSignal can send TERM instead of its timeout killSignal
   // and settle its callback while an uncooperative inspector remains alive.
   // Signal only this inspection child, explicitly, and hold its physical
   // permit until the subprocess has actually closed/reaped.
   if(child?.pid&&child.exitCode===null&&child.signalCode===null)try{child.kill('SIGKILL');}catch{}
   child?.stdout?.destroy();
  }
  function aborted(){terminate(Error('inspection cancelled'));}
  try{child=spawn(binary,args,{stdio:['ignore','pipe','ignore']});}
  catch(error){failure=error;finish();return;}
  child.stdout.on('data',chunk=>{if(!failure&&!buffer.append(chunk))terminate(Error('inspection output exceeds byte limit'));});
  child.stdout.on('error',terminate);
  child.once('error',error=>{failure??=error;});
  child.once('close',code=>finish(code));
  timer=setTimeout(()=>terminate(Error('inspection timed out')),Math.max(1,deadline-performance.now()));
  signal?.addEventListener('abort',aborted,{once:true});if(signal?.aborted)aborted();
 });
}
async function inspectRows(port,signal,deadline){
 // Preserve the legacy PATH-provided inspector contract. Only a missing or
 // non-executable command falls back to the stock system path, not an actual
 // inspection that reported unavailable/ambiguous ownership.
 const binaries=['lsof',...lsofPaths(process.platform).filter(x=>x!=='lsof')];
 const args=['-nP','-iTCP:'+port,'-sTCP:ESTABLISHED','-Fpun'];
 for(const binary of binaries){
  const remaining=deadline-performance.now();if(signal?.aborted||remaining<=0)return '';
  const result=await runInspector(binary,args,signal,Math.min(INSPECTION_TIMEOUT_MS,remaining));
  if(!result.error)return result.stdout;
  if(!['ENOENT','EACCES'].includes(result.error.code))return '';
 }
 return '';
}
async function inspectPeer(socket,port,signal,deadline){
 if(typeof process.getuid!=='function'||!exactSocket(socket,port)||signal?.aborted||performance.now()>=deadline)return false;
 const uid=process.getuid(),localPort=socket.localPort;
 for(let attempt=0;attempt<INSPECTION_ATTEMPTS;attempt++){
  if(signal?.aborted||performance.now()>=deadline||!exactSocket(socket,port)||socket.localPort!==localPort)return false;
  // Never reuse a transcript across a second connection or a retry.
  const rows=await inspectRows(port,signal,deadline);
  if(signal?.aborted||performance.now()>=deadline||!exactSocket(socket,port)||socket.localPort!==localPort)return false;
  const evidence=peerOwnerEvidence(rows,uid,port,localPort);
  if(evidence===true)return true;
  if(evidence===false)return false;
  if(attempt+1<INSPECTION_ATTEMPTS)try{await delay(Math.max(0,Math.min(RETRY_PAUSE_MS,deadline-performance.now())),undefined,{signal});}catch{return false;}
 }
 return false;
}

// One bounded admission pool for the external ownership proof. Its original
// four concurrent inspectors and two 500ms attempts are retained. The same
// 1025ms budget now covers queue residence and connection setup too; queued
// callers do not open any socket. Physical capacity is retained until a
// cancelled active operation really returns, so even late completion cannot
// overcommit inspectors or attach HTTP to an abandoned peer.
function createPeerAdmission({concurrency=MAX_CONCURRENT_INSPECTIONS,capacity=MAX_LIVE_ADMISSIONS,timeoutMs=ADMISSION_TIMEOUT_MS}={}){
 if(!Number.isSafeInteger(concurrency)||concurrency<1||!Number.isSafeInteger(capacity)||capacity<concurrency||!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw Error('invalid peer admission bounds');
 const queue=[];let active=0,live=0;
 const dispose=value=>value?.peer?.destroy?.();
 function drain(){
  while(active<concurrency&&queue.length){
   const entry=queue.shift();if(entry.done)continue;
   if(performance.now()>=entry.deadline){entry.expire();continue;}
   entry.phase='active';active++;
   Promise.resolve().then(()=>{
    if(!entry.done&&performance.now()>=entry.deadline)entry.expire();
    return entry.signal.aborted?{kind:'unverified'}:entry.operation(entry.signal,entry.deadline);
   }).then(value=>{
    // Promise completion can run before an overdue timer callback; elapsed
    // time itself, not the scheduler's event order, determines the permit.
    if(!entry.done&&performance.now()>=entry.deadline)entry.expire();
    if(entry.done||entry.signal.aborted)dispose(value);
    else entry.finish(value);
   },()=>{if(!entry.done){if(performance.now()>=entry.deadline)entry.expire();else entry.finish({kind:'unverified'});}}).finally(()=>{
    active--;live--;entry.phase='finished';drain();
   });
  }
 }
 function submit(operation,callerSignal){
  if(callerSignal?.aborted)return Promise.resolve({kind:'cancelled'});
  if(live>=capacity)return Promise.resolve({kind:'unverified',reason:'capacity'});
  return new Promise(resolve=>{
   const controller=new AbortController(),deadline=performance.now()+timeoutMs;let timer;
   const entry={phase:'queued',done:false,operation,deadline,signal:controller.signal,expire:()=>abandon({kind:'unverified',reason:'deadline'}),finish(value){
    if(entry.done){dispose(value);return;}
    entry.done=true;clearTimeout(timer);callerSignal?.removeEventListener('abort',cancel);resolve(value);
   }};
   function abandon(value){
    if(entry.done)return;
    controller.abort();
    if(entry.phase==='queued'){
     const index=queue.indexOf(entry);if(index!==-1)queue.splice(index,1);entry.phase='finished';live--;
    }
    entry.finish(value);
    drain();
   }
   function cancel(){abandon({kind:'cancelled'});}
   live++;queue.push(entry);callerSignal?.addEventListener('abort',cancel,{once:true});
   timer=setTimeout(entry.expire,Math.max(1,deadline-performance.now()));
   if(callerSignal?.aborted)cancel();else drain();
  });
 }
 return {submit,counts:()=>({active,queued:queue.length,live})};
}
const admission=createPeerAdmission();
// Retain the standalone helper shape for current consumers/tests. The caller
// owns the supplied socket; the gateway uses the pre-dial admission below.
async function ownsLocalPeer(socket,port,signal){
 const result=await admission.submit(async(checking,deadline)=>({kind:await inspectPeer(socket,Number(port),checking,deadline)?'verified':'unverified'}),signal);
 return result.kind==='verified';
}
function waitConnect(peer,signal){
 return new Promise((resolve,reject)=>{
  function cleanup(){peer.removeListener('connect',connected);peer.removeListener('error',failed);peer.removeListener('close',closed);signal.removeEventListener('abort',aborted);}
  function connected(){cleanup();resolve();}
  function failed(error){cleanup();reject(error);}
  function closed(){failed(Error('local endpoint closed before verification'));}
  function aborted(){failed(Error('local endpoint verification cancelled or timed out'));}
  peer.once('connect',connected);peer.once('error',failed);peer.once('close',closed);signal.addEventListener('abort',aborted,{once:true});
  if(signal.aborted)aborted();
 });
}
function prepareLocalPeer(host,port,signal){
 port=Number(port);
 if(host!=='127.0.0.1'||!validPort(port))return Promise.resolve({kind:'unverified'});
 return admission.submit(async(checking,deadline)=>{
  let peer,handedOff=false;
  try{
   // The caller scope owns the long-lived socket after proof. Only the raw
   // connection/inspection is subject to the short admission deadline.
   if(checking.aborted||performance.now()>=deadline)return {kind:'unverified'};
   try{peer=net.createConnection({host,port,signal});peer.on('error',noop);await waitConnect(peer,checking);}
   catch(error){return checking.aborted?{kind:'unverified'}:{kind:'connect-error',error};}
   if(!await inspectPeer(peer,port,checking,deadline)||checking.aborted||signal?.aborted||!usable(peer))return {kind:'unverified'};
   handedOff=true;return {kind:'peer',peer};
  }finally{if(!handedOff)peer?.destroy();}
 },signal);
}
module.exports={peerOwnerEvidence,createPeerAdmission,ownsLocalPeer,prepareLocalPeer,MAX_CONCURRENT_INSPECTIONS,MAX_LIVE_ADMISSIONS,ADMISSION_TIMEOUT_MS};
