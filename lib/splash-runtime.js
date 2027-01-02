#!/usr/bin/env node
'use strict';
const {performance}=require('node:perf_hooks');
// A durable process/lease registry. Every native readiness probe owns its connected peer.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {requireCallerParent,identity:processIdentity,pause}=require('./session-process.js');
const {inspectNative,canInspectPeer}=require('./splash-endpoint.js');
const {makeLeaseBinding}=require('./splash-lease.js');
const {kinds,nativeModel,uuid,phaseOf,validateRecord,beginDrain,finishDrain,SplashLocks,assertPortAvailable,
  read,writeRecord,current,isAlive,liveLeases,directory}=require('./splash-registry.js');
function positive(value, max) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) throw new Error('invalid positive runtime setting');
  return Number(value);
}
function occupied(port){
  return new Promise((resolve,reject)=>{
    const socket=net.connect({host:'127.0.0.1',port});
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',error=>{socket.destroy();if(error.code==='ECONNREFUSED')resolve(false);else reject(Error('cannot verify Splash listener availability'));});
    socket.setTimeout(500,()=>{socket.destroy();resolve(true);});
  });
}
function real(p) { return fs.realpathSync(p); }
function parseAcquire(kind,args){
  let token=crypto.randomUUID(),cancelFile=null;
  if(args.at(-2)==='--cancel-file'){
    cancelFile=args.at(-1);args=args.slice(0,-2);
    if(!path.isAbsolute(cancelFile)||path.basename(cancelFile)!=='cancelled')throw Error('invalid Splash cancellation binding');
  }
  if(args.at(-2)==='--lease-token'){token=args.at(-1);args=args.slice(0,-2);}
  if(!uuid(token)||args.length<8||args.length>9)throw Error('invalid Splash acquisition binding');
  const [model,targetArg,draftArg,portArg,contextArg,sessionArg,binary,waitArg,mmprojArg]=args;
  if(!kinds[kind].includes(model))throw Error('unsupported Splash model');
  if(typeof binary!=='string'||!binary||/[\0\r\n]/.test(binary))throw Error('invalid Splash executable');
  // The synchronous launcher and the asynchronous gate each own their
  // actual acquisition child. A foreign live PID cannot mint a lease.
  const parent=requireCallerParent(positive(sessionArg,2147483647));
  const session={pid:parent.pid,stamp:parent.stamp};
  const target=real(targetArg),draft=real(draftArg),port=positive(portArg,65535),cap=positive(contextArg,1048576),wait=positive(waitArg,3600);
  const targetStat=fs.statSync(target),isGgufTarget=targetStat.isFile()&&path.extname(target).toLowerCase()==='.gguf';
  const supportsGguf=kind==='inkling-unbound'||kind==='qwen4';
  if(!fs.statSync(draft).isDirectory())throw Error('Splash draft must be a local directory');
  if(kind==='inkling-unbound'?!isGgufTarget:(supportsGguf?!isGgufTarget&&!targetStat.isDirectory():!targetStat.isDirectory())){
    throw Error(kind==='inkling-unbound'?'Inkling Unbound target must be a local GGUF file':(supportsGguf?'Splash model must be a local directory or GGUF file':'Splash model must be a local directory'));
  }
  if(kind==='inkling-unbound'&&!mmprojArg)throw Error('Inkling Unbound requires a local GGUF vision projector');
  if((!supportsGguf||!isGgufTarget)&&mmprojArg)throw Error(supportsGguf?'a GGUF projector requires a local GGUF model file':'Splash projector is only accepted for GGUF Splash models');
  const mmproj=mmprojArg?real(mmprojArg):null;
  if(mmproj&&(!fs.statSync(mmproj).isFile()||path.extname(mmproj).toLowerCase()!=='.gguf'))throw Error(kind==='inkling-unbound'?'Inkling Unbound projector must be a local GGUF file':'Splash projector must be a local GGUF file');
  return {model,nativeModel:nativeModel(model),target,draft,port,cap,session,binary,wait,mmproj,token,cancelFile};
}
function sameConfiguration(record,p,kind){
  const sameSource=record.target===p.target&&record.draft===p.draft&&record.port===p.port&&record.binary===p.binary&&(record.mmproj||null)===p.mmproj;
  if(record.model!==p.model&&sameSource&&kinds[kind].includes(record.model))
    throw Error('Splash is still running as '+record.model+'; the readable model name '+p.model+' takes effect after the current session finishes and its backend restarts. The existing session was left running');
  if(record.model!==p.model||!sameSource||(record.nativeModel||record.model)!==p.nativeModel)throw Error('another Splash configuration owns this model runtime');
}
async function verifyLive(record,ready=false,options={}){
  if(!current(record.process))return null;
  const status=await inspectNative(record,ready,options);
  if(!status)throw Error('managed Splash identity cannot be verified; preserving the existing process and leases');
  return status;
}
// Mark the model and listener locks non-recoverable only while a newly
// detached child may exist without a durable birth record.
async function startRegistered(record,p,dir,file,locks){
  const command=['serve','--model',p.nativeModel,'--model-dir',p.target,'--draft-model',p.draft,'--port',String(p.port)];
  if(p.nativeModel!==p.model)command.push('--served-model-name',p.model,'--announce-served-name');
  if(p.mmproj)command.push('--mmproj',p.mmproj);
  locks.markRecoverable(false);locks.unknownChild=true;
  let child;
  try{
    const log=fs.openSync(path.join(dir,'server.log'),'a',0o600);
    try{child=spawn(p.binary,command,{detached:true,stdio:['ignore',log,log]});}finally{fs.closeSync(log);}
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  }catch(error){
    if(!child?.pid){locks.unknownChild=false;locks.markRecoverable(true);}
    throw Error('Splash executable could not start: '+error.message);
  }
  const snapshot=processIdentity(child.pid);
  if(!snapshot||snapshot.parent!==process.pid){
    let exited=child.exitCode!==null||child.signalCode!==null;
    if(!snapshot&&!exited)try{process.kill(child.pid,0);}catch(error){if(error.code==='ESRCH')exited=true;}
    if(exited){locks.unknownChild=false;locks.markRecoverable(true);}
    child.unref();throw Error('Splash child process ownership cannot be verified');
  }
  child.unref();record.process={pid:child.pid,stamp:snapshot.stamp};locks.unknownChild=false;
  writeRecord(file,record);locks.markRecoverable(true);
}
async function publish(value){
  process.stdout.on('error',()=>{});
  await new Promise((resolve,reject)=>process.stdout.write(JSON.stringify(value),error=>error?reject(error):resolve()));
}
async function main(){
  let [operation,kind,stateRoot,...args]=process.argv.slice(2);
  if(!['acquire','release'].includes(operation)||!Object.hasOwn(kinds,kind)||!stateRoot||!path.isAbsolute(stateRoot))throw Error('invalid Splash state binding');
  const p=operation==='acquire'?parseAcquire(kind,args):null;
  if(p&&!canInspectPeer())throw Error('Splash cannot inspect local endpoint ownership; restore system lsof or Linux procfs before starting the model');
  const token=p?p.token:args[0];
  if(operation==='release'&&(args.length!==1||typeof token!=='string'||!token))throw Error('invalid Splash release binding');
  fs.mkdirSync(stateRoot,{recursive:true,mode:0o700});stateRoot=real(stateRoot);
  const state=path.join(stateRoot,kind);directory(state);
  const file=path.join(state,'server.json');
  let interrupted=false,record,created=false,committed=false;
  const startupAbort=new AbortController();
  const onSignal=()=>{interrupted=true;if(p)startupAbort.abort();};process.on('SIGTERM',onSignal);process.on('SIGINT',onSignal);
  const cancelled=()=>interrupted||Boolean(p&&(!isAlive(p.session)||(p.cancelFile&&fs.existsSync(p.cancelFile))));
  const locks=new SplashLocks(stateRoot,cancelled);
  try{
    await locks.acquire(state);record=read(file);
    if(record)validateRecord(record,kind);
    if(operation==='release'){
      if(!record)return;
      const phase=phaseOf(record);
      if(phase==='draining'){
        if(record.drain.token!==token)return;
        await locks.acquirePorts([record.port]);await finishDrain(file,record);return;
      }
      if(phase==='starting'){
        if(record.startup?.token!==token)return;
        await locks.acquirePorts([record.port]);
        record=beginDrain(file,record,token);await finishDrain(file,record);return;
      }
      if(!record.leases.some(l=>l.token===token))return;
      await locks.acquirePorts([record.port]);
      // A non-last release also validates the actual live source and
      // instance, rather than silently rewriting a corrupted registration.
      await verifyLive(record);
      const remaining=liveLeases(record).filter(l=>l.token!==token);
      if(remaining.length){record.leases=remaining;writeRecord(file,record);return;}
      record=beginDrain(file,record,token);await finishDrain(file,record);return;
    }
    // If a dead previous configuration used another port, retain both
    // sorted reservations until its record is safely retired.
    await locks.acquirePorts(record?[record.port,p.port]:[p.port]);
    if(cancelled())throw Error('session ended during Splash startup');
    if(record){
      const phase=phaseOf(record);
      if(phase==='draining'){
        await finishDrain(file,record);record=null;
      }else if(phase==='starting'){
        // No client has received a ready lease; clean the known registered
        // incomplete attempt instead of adopting a half-started native.
        record=beginDrain(file,record,null);await finishDrain(file,record);record=null;
      }else{
        const remaining=liveLeases(record);
        if(remaining.some(l=>l.token===token))throw Error('Splash acquisition token already owns a lease');
        if(!current(record.process)){
          if(remaining.length)throw Error('Splash runtime exited with live leases; release them before restarting');
          record=beginDrain(file,record,null);await finishDrain(file,record);record=null;
        }else{
          sameConfiguration(record,p,kind);
          await verifyLive(record,true,{signal:startupAbort.signal});record.leases=remaining;
        }
      }
    }
    assertPortAvailable(stateRoot,kind,p.port);
    if(cancelled())throw Error('session ended during Splash startup');
    const expiresAt=performance.now()+p.wait*1000;
    if(!record){
      if(await occupied(p.port))throw Error(`port ${p.port} belongs to an unmanaged listener; not replacing it`);
      if(cancelled())throw Error('session ended during Splash startup');
      record={schema:1,model:p.model,...(p.nativeModel!==p.model?{nativeModel:p.nativeModel}:{}),target:p.target,draft:p.draft,port:p.port,binary:p.binary,
        ...(p.mmproj?{mmproj:p.mmproj}:{}),process:null,instance:null,phase:'starting',startup:{token,session:p.session},leases:[]};created=true;
      await startRegistered(record,p,state,file,locks);
    }
    let s;
    while(!(s=await inspectNative(record,true,{expiresAt,signal:startupAbort.signal}))){
      if(cancelled()||!isAlive(record.process))throw Error('Splash startup was interrupted or exited; inspect server.log');
      if(performance.now()>=expiresAt)throw Error('Splash startup timed out; inspect server.log');
      await pause(Math.min(250,Math.max(1,expiresAt-performance.now())));
    }
    if(cancelled()||!isAlive(record.process))throw Error('session ended during Splash startup');
    const context=Math.min(positive(s.maximum_context_tokens,1048576),p.cap);
    record.instance=s.instance.id;record.phase='ready';delete record.startup;record.leases=liveLeases(record);
    record.leases.push({token,session:p.session});
    if(performance.now()>=expiresAt)throw Error('Splash startup timed out; inspect server.log');
    writeRecord(file,record);committed=true;
    if(cancelled())throw Error('session ended during Splash startup');
    if(performance.now()>=expiresAt)throw Error('Splash startup timed out; inspect server.log');
    await publish({lease:token,context,url:`http://127.0.0.1:${p.port}`,model:p.model,binding:makeLeaseBinding(kind,stateRoot,record,token,p.session)});
    if(cancelled())throw Error('session ended during Splash startup');
  }catch(error){
    if(operation==='acquire'&&record&&(created||committed)){
      try{
        if(created&&record.process){
          record=beginDrain(file,record,token);await finishDrain(file,record);
          if(!locks.unknownChild)locks.markRecoverable(true);
        }else if(created&&!locks.unknownChild)locks.markRecoverable(true);
        else if(committed){
          const remaining=liveLeases(record).filter(l=>l.token!==token);
          if(remaining.length){record.leases=remaining;writeRecord(file,record);}
          else{await verifyLive(record);record=beginDrain(file,record,token);await finishDrain(file,record);}
        }
      }catch(cleanup){throw Error(error.message+'; cleanup failed: '+cleanup.message);}
    }
    throw error;
  }finally{try{locks.release();}finally{process.removeListener('SIGTERM',onSignal);process.removeListener('SIGINT',onSignal);}}
}
main().catch(error=>{console.error('Splash: '+error.message);process.exitCode=1;});
