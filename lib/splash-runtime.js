#!/usr/bin/env node
'use strict';
// A process/lease registry only. Requests go directly to Splash's native API.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const {requireCallerParent,identity:processIdentity,pause}=require('./session-process.js');
const {kinds,nativeModel,uuid,phaseOf,validateRecord,beginDrain,finishDrain,SplashLocks,assertPortAvailable,
  read,writeRecord,current,isAlive,liveLeases,directory}=require('./splash-registry.js');
function positive(value, max) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) throw new Error('invalid positive runtime setting');
  return Number(value);
}
// Preserve the 2s status probe budget, including a peer that continuously
// trickles bytes without completing its JSON document.
function json(port,route){
  return new Promise((resolve,reject)=>{
    let request,response,timer,settled=false,bytes=0;const chunks=[];
    const finish=(error,value)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      if(error){response?.destroy();request?.destroy();reject(error);}else resolve(value);
    };
    request=http.get({host:'127.0.0.1',port,path:route},res=>{
      response=res;
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>8*1024*1024)return finish(Error('status too large'));chunks.push(chunk);});
      res.on('end',()=>{try{if(res.statusCode!==200)throw Error('status unavailable');finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(error){finish(error);}});
      res.on('error',finish);res.on('aborted',()=>finish(Error('status interrupted')));
    });
    request.on('error',finish);timer=setTimeout(()=>finish(Error('status timeout')),2000);
  });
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
function projectorIdentity(record) {
  // Splash's immutable assembly is the actual argument of the owned server
  // process. /status has no projector-path field; the native assembly links
  // the GGUF projector at vision/mmproj.gguf and records its original path.
  const command = execFileSync('ps', ['-ww','-p',String(record.process.pid),'-o','command='], {encoding:'utf8',stdio:['ignore','pipe','ignore']});
  const match = command.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
  if (!match || !path.isAbsolute(match[1])) return false;
  const assembly = real(match[1]);
  const metadata = JSON.parse(fs.readFileSync(path.join(assembly,'model.json'),'utf8'));
  return metadata?.target_format === 'gguf' && metadata.vision_format === 'gguf' &&
    real(metadata.model) === record.target &&
    real(metadata.files?.['vision/mmproj.gguf']?.path) === record.mmproj &&
    real(path.join(assembly,'vision/mmproj.gguf')) === record.mmproj;
}
async function identity(record, ready = true) {
  if (!isAlive(record.process)) return null;
  try {
    const s = await json(record.port, '/status');
    if ((ready && !s.ready) || typeof s.instance?.id !== 'string' || !s.instance.id || s.instance?.pid !== record.process.pid || s.instance?.model !== (record.nativeModel || record.model) ||
        (record.instance && s.instance?.id !== record.instance) || real(s.memory_plan?.model?.model_name) !== record.target) return null;
    if ((record.mmproj || record.model === 'inkling-2-mini-unbound-v3') &&
        (!record.mmproj || s.vision !== true || !projectorIdentity(record))) return null;
    const models = await json(record.port, '/v1/models');
    if (!models.data?.some(m => m.id === record.model)) return null;
    if (record.nativeModel && (models.data[0]?.id !== record.model || !models.data.some(m => m.id === record.nativeModel))) return null;
    return isAlive(record.process)?s:null;
  } catch { return null; }
}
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
async function verifyLive(record,ready=false){
  if(!current(record.process))return null;
  const status=await identity(record,ready);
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
  const token=p?p.token:args[0];
  if(operation==='release'&&(args.length!==1||typeof token!=='string'||!token))throw Error('invalid Splash release binding');
  fs.mkdirSync(stateRoot,{recursive:true,mode:0o700});stateRoot=real(stateRoot);
  const state=path.join(stateRoot,kind);directory(state);
  const file=path.join(state,'server.json');
  let interrupted=false,record,created=false,committed=false;
  const onSignal=()=>{interrupted=true;};process.on('SIGTERM',onSignal);process.on('SIGINT',onSignal);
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
          await verifyLive(record,true);record.leases=remaining;
        }
      }
    }
    assertPortAvailable(stateRoot,kind,p.port);
    if(cancelled())throw Error('session ended during Splash startup');
    const deadline=Date.now()+p.wait*1000;
    if(!record){
      if(await occupied(p.port))throw Error(`port ${p.port} belongs to an unmanaged listener; not replacing it`);
      if(cancelled())throw Error('session ended during Splash startup');
      record={schema:1,model:p.model,...(p.nativeModel!==p.model?{nativeModel:p.nativeModel}:{}),target:p.target,draft:p.draft,port:p.port,binary:p.binary,
        ...(p.mmproj?{mmproj:p.mmproj}:{}),process:null,instance:null,phase:'starting',startup:{token,session:p.session},leases:[]};created=true;
      await startRegistered(record,p,state,file,locks);
    }
    let s;
    while(!(s=await identity(record))){
      if(cancelled()||!isAlive(record.process))throw Error('Splash startup was interrupted or exited; inspect server.log');
      if(Date.now()>deadline)throw Error('Splash startup timed out; inspect server.log');
      await pause(250);
    }
    if(cancelled()||!isAlive(record.process))throw Error('session ended during Splash startup');
    const context=Math.min(positive(s.maximum_context_tokens,1048576),p.cap);
    record.instance=s.instance.id;record.phase='ready';delete record.startup;record.leases=liveLeases(record);
    record.leases.push({token,session:p.session});writeRecord(file,record);committed=true;
    if(cancelled())throw Error('session ended during Splash startup');
    await publish({lease:token,context,url:`http://127.0.0.1:${p.port}`,model:p.model});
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
