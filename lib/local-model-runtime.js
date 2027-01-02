#!/usr/bin/env node
'use strict';
// Lifecycle only: native engines and the existing protocol adapter own inference.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const {requireCallerParent,pidNumber,identity}=require('./session-process.js');
const {KEY,modelKey,phaseOf,read,writeRecord,validateRecord,current,isAlive,liveLeases,
 makeDrain,finishDrain,directory,RegistryLocks,assertPortsAvailable}=require('./local-runtime-registry.js');
const {pos,plan,nativeArgs}=require('./local-runtime-plan.js');
const {nativeIdentity,adapterIdentity,boundedInspection,canInspectPeer}=require('./local-runtime-endpoint.js');
const {makeLeaseBinding,adapterStartBinding}=require('./local-runtime-lease.js');
function occupied(port){return new Promise((resolve,reject)=>{
 const socket=net.connect({host:'127.0.0.1',port});
 socket.once('connect',()=>{socket.destroy();resolve(true);});
 socket.once('error',error=>{socket.destroy();if(error.code==='ECONNREFUSED')resolve(false);else reject(Error('cannot verify local listener availability'));});
 socket.setTimeout(500,()=>{socket.destroy();resolve(true);});
});}
function runtimeEnv(){const env={};
 for(const k of ['PATH','HOME','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TMPDIR','TMP','TEMP','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','DYLD_LIBRARY_PATH','DYLD_FALLBACK_LIBRARY_PATH','LD_LIBRARY_PATH','CUDA_VISIBLE_DEVICES'])if(process.env[k]!==undefined)env[k]=process.env[k];
 return {...env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'};}
// Mark the held model/port locks non-recoverable across the small interval
// where a detached child exists but its birth has not been durably recorded.
// A hard crash there must fail closed; a known registered child is recoverable.
async function startRegistered(r,part,binary,args,log,file,locks,env=runtimeEnv()){
 locks.markRecoverable(false);
 locks.unknownChild=true;
 let child;
 try{
  const fd=fs.openSync(log,'a',0o600);
  try{child=spawn(binary,args,{detached:true,stdio:['ignore',fd,fd],env});}
  finally{fs.closeSync(fd);}
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
 }catch(error){
  if(!child?.pid){locks.unknownChild=false;locks.markRecoverable(true);}
  throw Error('local backend could not start: '+error.message);
 }
 // The spawn event confirms launch; the child may still have exited before
 // ps. A live unregistered child is not safe to infer from its port.
 const snapshot=identity(child.pid);
 let processRecord;
 // Even an immediately exited, unreaped child can have a verifiable
 // birth/parent snapshot. Such a record is safe to clean as a dead child.
 if(snapshot&&snapshot.parent===process.pid)processRecord={pid:child.pid,stamp:snapshot.stamp};
 if(!processRecord){
  let exited=child.exitCode!==null||child.signalCode!==null;
  if(!snapshot&&!exited)try{process.kill(child.pid,0);}catch(error){if(error.code==='ESRCH')exited=true;}
  if(exited){locks.unknownChild=false;locks.markRecoverable(true);}
  child.unref();throw Error('local process ownership cannot be verified');
 }
 child.unref();r[part]=processRecord;locks.unknownChild=false;
 writeRecord(file,r);locks.markRecoverable(true);
}
// Releasing a ready pair verifies any surviving endpoint, but a dead
// registered adapter must not prevent cleanup of a still-owned native.
async function verifyReady(r,options={}){
 const nativeLive=Boolean(current(r.native)),adapterLive=Boolean(r.adapter&&current(r.adapter));
 const native=nativeLive?await nativeIdentity(r,options):null;
 if(nativeLive&&!native)throw Error('managed local model identity changed; existing processes left untouched');
 const adapter=adapterLive?await adapterIdentity(r,options):r.plan.backend==='splash'?{bound:true}:null;
 if(adapterLive&&!adapter)throw Error('managed local adapter identity changed; existing processes left untouched');
 return {ready:nativeLive&&(r.plan.backend==='splash'||adapterLive),native,adapter};
}
async function beginDrain(file,r,token,trustedStartup=false){
 if(!trustedStartup&&r.verified)await verifyReady(r);
 // Apply the transition before either signal. A retry knows which exact
 // token authorized teardown and does not need HTTP health after shutdown.
 const draining=makeDrain(r,token);writeRecord(file,draining);return draining;
}
async function input(){let result='';for await(const chunk of process.stdin){result+=chunk;
 if(result.length>65536)throw Error('local plan is too large');}return JSON.parse(result);}
const leaseToken=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
async function publish(value){
 // EPIPE or another publication failure must undo only this acquisition.
 // Keep an error listener through process exit; write's callback carries
 // the error to the same cleanup path as startup failure.
 process.stdout.on('error',()=>{});
 await new Promise((resolve,reject)=>process.stdout.write(JSON.stringify(value),error=>error?reject(error):resolve()));
}
async function main(){
 let [action,root,...args]=process.argv.slice(2);
 if(!['acquire','release'].includes(action)||!root||!path.isAbsolute(root))throw Error('invalid local lifecycle command');
 let p,key,session,token;
 if(action==='acquire'){
  const parent=requireCallerParent(pidNumber(args[0]));session={pid:parent.pid,stamp:parent.stamp};
  p=plan(await input());key=modelKey(p);token=args[1]??crypto.randomUUID();
  if(!leaseToken(token)||args.length>2)throw Error('invalid local acquisition binding');
 }else{
  key=args[0];token=args[1];if(!KEY.test(key)||!token||args.length!==2)throw Error('invalid local release binding');
 }
 fs.mkdirSync(root,{recursive:true,mode:0o700});root=fs.realpathSync(root);
 const dir=path.join(root,key);directory(dir);const file=path.join(dir,'server.json');
 let interrupted=false,r,created=false,committed=false;
 const acquisition=new AbortController();
 const onSignal=()=>{interrupted=true;if(action==='acquire')acquisition.abort();};
 process.on('SIGTERM',onSignal);process.on('SIGINT',onSignal);
 const cancelled=()=>interrupted||Boolean(session&&!isAlive(session));
 const locks=new RegistryLocks(root,cancelled);
 try{
  await locks.acquire(dir);r=read(file);
  if(r)validateRecord(r,key,action==='acquire'?p:null);
  if(action==='release'){
   if(!r)return;
   if(phaseOf(r)==='draining'){
    if(r.drain.token!==token)return;
    await locks.acquirePorts(r.plan);await finishDrain(file,r);return;
   }
   if(phaseOf(r)==='starting'){
    if(r.startup?.token!==token)return;
    await locks.acquirePorts(r.plan);
    r=await beginDrain(file,r,token,true);await finishDrain(file,r);return;
   }
   if(!r.leases.some(x=>x.token===token))return;
   await locks.acquirePorts(r.plan);
   const remaining=liveLeases(r).filter(x=>x.token!==token);
   if(remaining.length){r.leases=remaining;writeRecord(file,r);return;}
   r=await beginDrain(file,r,token);await finishDrain(file,r);return;
  }
  await locks.acquirePorts(p);
  if(cancelled())throw Error('local session ended during startup');
  if(!canInspectPeer())throw Error('cannot inspect local endpoint ownership; restore system lsof or Linux procfs before starting the model');
  const startupMs=pos(process.env.CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS||900,3600)*1000;
  let expiresAt=performance.now()+startupMs;
  const inspect=operation=>boundedInspection(Infinity,acquisition.signal,operation,{expiresAt});
  let native=null;
  if(r){
   const phase=phaseOf(r);
   if(phase==='draining'){await finishDrain(file,r);r=null;}
   else if(phase==='starting'){
    // A safely registered incomplete startup has no leases. Recover that
    // exact attempt instead of attaching to a half-initialized pair.
    r=await beginDrain(file,r,null);await finishDrain(file,r);r=null;
   }else{
    const remaining=liveLeases(r);
    if(remaining.some(l=>l.token===token))throw Error('local acquisition token already owns a lease');
    const observed=await inspect(options=>verifyReady(r,options));
    if(!observed)throw Error(cancelled()?'local session ended during startup':'local model startup timed out; inspect server.log');
    if(!observed.ready||!observed.adapter?.bound){
     if(remaining.length)throw Error(!observed.ready?'local runtime exited with live leases; release them before restarting':'managed local adapter predates native ownership checks; release existing sessions before restarting');
     // Old adapters remain safe to RELEASE, but cannot promise that a new
     // lease protects the next native socket. Only restart a lease-free pair.
     r=await beginDrain(file,r,null);await finishDrain(file,r);r=null;
    }else {r.leases=remaining;native=observed.native;}
   }
  }
  // The port lock covers both the idle check and child registration/readiness.
  // Existing private reservations continue to own their ports even if an
  // endpoint is temporarily absent while its live leases are still present.
  assertPortsAvailable(root,p,key);
  if(cancelled())throw Error('local session ended during startup');
  if(!r){
   // A recovered durable drain has its own original termination budget;
   // only the subsequent fresh load consumes the configured startup time.
   expiresAt=performance.now()+startupMs;
   for(const port of p.backend==='splash'?[p.nativePort]:[p.nativePort,p.adapterPort])
    if(await occupied(port))throw Error(`port ${port} belongs to an unmanaged listener; not replacing it`);
   if(cancelled())throw Error('local session ended during startup');
   r={schema:1,key,plan:p,native:null,adapter:null,instance:null,verified:false,phase:'starting',startup:{token,session},leases:[]};created=true;
   await startRegistered(r,'native',p.binary,nativeArgs(p),path.join(dir,'server.log'),file,locks);
  }
  async function waitNative(){
   let observed;
   while(!(observed=await inspect(options=>nativeIdentity(r,options)))){
    if(cancelled()||!isAlive(r.native))throw Error('local model startup was interrupted or exited; inspect server.log');
    if(performance.now()>=expiresAt)throw Error('local model startup timed out; inspect server.log');
    await pause(Math.min(200,Math.max(1,expiresAt-performance.now())));
   }
   return observed;
  }
  if(!native)native=await waitNative();
  if(cancelled())throw Error('local session ended during startup');
  if(p.backend!=='splash'&&!r.adapter){
   if(await occupied(p.adapterPort))throw Error('local adapter port became occupied; existing listener left untouched');
   if(cancelled())throw Error('local session ended during startup');
   await startRegistered(r,'adapter',process.execPath,[path.join(__dirname,'anthropic-openai-proxy.mjs'),'--registered-runtime'],path.join(dir,'adapter.log'),file,locks,
    {...runtimeEnv(),CROUTER_REGISTERED_LOCAL_RUNTIME:adapterStartBinding(root,r),MLX_ALLOW_ANY_MODEL:'0',MLX_INHERIT_DEFAULTS:'1',MLX_HEARTBEAT_INTERVAL_MS:'60000',MLX_PROXY_PORT:String(p.adapterPort),MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(p.nativePort),MLX_MODEL:p.id,MLX_UPSTREAM_MODEL:p.backend==='mlx-vlm'?p.source:p.id});
   let adapter;
   while(!(adapter=await inspect(options=>adapterIdentity(r,options)))){
    if(cancelled()||r.adapter&&!isAlive(r.adapter)||!isAlive(r.native))throw Error('local adapter startup was interrupted or exited; inspect adapter.log');
    if(performance.now()>=expiresAt)throw Error('local adapter startup timed out');
    await pause(Math.min(100,Math.max(1,expiresAt-performance.now())));
   }
   if(!adapter.bound)throw Error('local adapter does not support registered native ownership checks');
   // Native ownership can change while the adapter is opening. Recheck its
   // actual endpoint using the same overall startup deadline before commit.
   native=await waitNative();
  }
  // The native can exit while its adapter is starting. Do not publish a
  // ready lease unless both endpoints and the caller are still live.
  if(cancelled()||!isAlive(r.native)||r.adapter&&!isAlive(r.adapter))throw Error('local session ended or backend exited during startup');
  if(performance.now()>=expiresAt)throw Error('local model startup timed out; inspect server.log');
  r.verified=true;r.phase='ready';delete r.startup;r.instance=native.instance;r.leases=liveLeases(r);
  r.leases.push({token,session});
  if(performance.now()>=expiresAt)throw Error('local model startup timed out; inspect server.log');
  writeRecord(file,r);committed=true;
  if(cancelled())throw Error('local session ended during startup');
  if(performance.now()>=expiresAt)throw Error('local model startup timed out; inspect server.log');
  const cap=native.context===null?(p.contextTokens??null):p.contextTokens==null?native.context:Math.min(native.context,p.contextTokens);
  await publish({key,lease:token,context:cap,url:`http://127.0.0.1:${p.backend==='splash'?p.nativePort:p.adapterPort}`,model:p.id,binding:makeLeaseBinding(root,r,token,session)});
  if(cancelled())throw Error('local session ended during startup');
 }catch(error){
  if(action==='acquire'&&r&&(created||committed)){
   try{
    if(created&&r.native){
     // Created children have exact birth records even before HTTP readiness.
     r=await beginDrain(file,r,token,true);await finishDrain(file,r);
     if(!locks.unknownChild)locks.markRecoverable(true);
    }else if(created&&!locks.unknownChild)locks.markRecoverable(true);
    else if(committed){
     const remaining=liveLeases(r).filter(l=>l.token!==token);
     if(remaining.length){r.leases=remaining;writeRecord(file,r);}
     else{r=await beginDrain(file,r,token);await finishDrain(file,r);}
    }
   }catch(cleanup){throw Error(error.message+'; cleanup failed: '+cleanup.message);}
  }
  throw error;
 }finally{try{locks.release();}finally{
  process.removeListener('SIGTERM',onSignal);process.removeListener('SIGINT',onSignal);
 }}
}
main().catch(e=>{console.error('Local model: '+e.message);process.exitCode=1;});
