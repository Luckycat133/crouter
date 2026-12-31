'use strict';
// Legacy Splash has its own six model kinds and pre-existing ownerless-lock
// format. Share process-birth checks, atomic writes and retirement with the
// registered-model registry without changing that legacy state layout.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {pause}=require('./session-process.js');
const {read,write,writeRecord,digest,without,current,isAlive,owned,liveLeases,stopOwned,directory,retireLock}=require('./local-runtime-registry.js');
const kinds={inkling:['inkling-2-mini','local/inkling2-mini-nvfp4'],qwen36:['hauhau/qwen3.6-35b-a3b','local/qwen36-vision'],qwen38:['splash/qwen3.8-27b'],'qwen38-huihui':['splash-huihui/qwen3.8-27b'],'inkling-unbound':['inkling-2-mini-unbound-v3'],qwen4:['splash/qwen4-35b-a3b']};
const LOCK_TIMEOUT_MS=1100000, OWNERLESS_GRACE_MS=10000, LOCK_POLL_MS=100;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.length>0&&!/[\0\r\n]/.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const proc=value=>object(value)&&Number.isSafeInteger(value.pid)&&value.pid>1&&value.pid<=2147483647&&text(value.stamp);
const validPort=port=>Number.isInteger(port)&&port>0&&port<=65535;
const nativeModel=model=>model.includes('/')?model:'splash/'+model;
const phaseOf=record=>record.phase===undefined?(record.instance?'ready':'starting'):record.phase;
function invalidRecord(){throw Error('Splash process identity cannot be verified; preserving the existing record and leases');}
function validateRecord(record,kind){
  if(!object(record)||!kinds[kind]?.includes(record.model))throw Error('Splash record model does not match its runtime kind; preserving the existing process and leases');
  if(record.schema!==1||!text(record.target)||!path.isAbsolute(record.target)||!text(record.draft)||!path.isAbsolute(record.draft)||
    !validPort(record.port)||!text(record.binary)||!proc(record.process)||
    (record.nativeModel!==undefined&&record.nativeModel!==nativeModel(record.model))||
    (record.mmproj!==undefined&&(!text(record.mmproj)||!path.isAbsolute(record.mmproj)||!['qwen4','inkling-unbound'].includes(kind)))||
    (kind==='inkling-unbound'&&!record.mmproj)||
    (record.instance!==null&&!text(record.instance))||!Array.isArray(record.leases)||
    record.leases.some(l=>!object(l)||!text(l.token)||!proc(l.session))||
    new Set(record.leases.map(l=>l.token)).size!==record.leases.length)invalidRecord();
  // An old schema-1 record had neither phase nor seal. Accept it only in
  // that exact legacy shape; verify its actual live native identity before use.
  if(record.recordSeal!==undefined||record.phase!==undefined){
    if(record.recordSeal!==digest(without(record,'recordSeal')))invalidRecord();
  }
  const phase=phaseOf(record);
  if(phase==='ready'){
    if(!record.instance||record.startup!==undefined||record.drain!==undefined)invalidRecord();
  }else if(phase==='starting'){
    if(record.instance!==null||record.leases.length||record.drain!==undefined||
      (record.phase!==undefined&&(!object(record.startup)||!uuid(record.startup.token)||!proc(record.startup.session))))invalidRecord();
  }else if(phase==='draining'){
    if(record.leases.length||record.startup!==undefined||!object(record.drain)||
      (record.drain.token!==null&&!text(record.drain.token))||typeof record.drain.stopped!=='boolean')invalidRecord();
  }else invalidRecord();
}
function beginDrain(file,record,token){
  const draining={...without(record,'startup'),phase:'draining',leases:[],drain:{token,stopped:false}};
  writeRecord(file,draining);return draining;
}
async function finishDrain(file,record){
  if(!record.drain.stopped){
    await stopOwned(record.process,'Splash is still draining; not forcing termination');
    record.drain.stopped=true;writeRecord(file,record);
  }
  fs.rmSync(file,{force:true});
}
function lockOwnerValid(owner){
  if(!proc(owner)||!text(owner.token)||(owner.recoverable!==undefined&&(typeof owner.recoverable!=='boolean'||!uuid(owner.token))))throw Error('unverifiable Splash lifecycle lock; inspect its private state');
}
function lockStat(lockDir){
  try{const stat=fs.lstatSync(lockDir);if(!stat.isDirectory())throw Error('unverifiable Splash lifecycle lock; inspect '+lockDir);return stat;}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
}
const sameStat=(a,b)=>Boolean(a&&b&&a.dev===b.dev&&a.ino===b.ino&&a.birthtimeMs===b.birthtimeMs);
function observe(lockDir){
  const before=lockStat(lockDir);if(!before)return null;
  let owner,invalid;
  try{owner=read(path.join(lockDir,'owner'));if(owner)lockOwnerValid(owner);}
  catch(error){invalid=error;}
  const after=lockStat(lockDir);
  if(!sameStat(before,after))return null;
  if(invalid)throw invalid;
  return {stat:after,owner};
}
const sameGeneration=(a,b)=>Boolean(a&&b&&sameStat(a.stat,b.stat)&&a.owner?.token===b.owner?.token);
function stale(observed,lockDir){
  if(observed.owner){
    if(current(observed.owner))return false;
    if(observed.owner.recoverable===false)throw Error('interrupted Splash lifecycle lock at '+lockDir+'; inspect the unregistered child before retrying');
    return true; // older dead-owner records have no recoverable flag
  }
  return Date.now()-observed.stat.mtimeMs>OWNERLESS_GRACE_MS;
}
function existingReclaimer(lockDir,observed,marker){
  const again=observe(lockDir);if(!sameGeneration(observed,again))return false;
  let info,claimant;
  try{
    info=fs.lstatSync(marker);if(!info.isFile())throw Error('unverifiable Splash lock recovery marker at '+marker+'; inspect before retrying');
    try{claimant=read(marker);}catch(error){if(error instanceof SyntaxError){/* initializing */}else throw error;}
  }catch(error){if(error.code==='ENOENT')return false;throw error;}
  if(claimant){
    lockOwnerValid(claimant);
    let active;
    try{active=current(claimant);}catch(error){
      if(!sameGeneration(observed,observe(lockDir)))return false;
      throw Error('unverifiable Splash lock recovery marker at '+marker+'; '+error.message);
    }
    if(!active&&sameGeneration(observed,observe(lockDir))&&read(marker)?.token===claimant.token)
      throw Error('interrupted Splash lock recovery at '+marker+'; inspect this stale marker before retrying');
  }else if(Date.now()-info.mtimeMs>OWNERLESS_GRACE_MS){
    try{if(!sameStat(info,fs.lstatSync(marker)))return false;}
    catch(error){if(error.code==='ENOENT')return false;throw error;}
    throw Error('unverifiable Splash lock recovery marker at '+marker+'; inspect before retrying');
  }
  return false;
}
function reclaimStale(lockDir,observed){
  if(!sameGeneration(observed,observe(lockDir)))return false;
  // New owners have an exact UUID generation. A stale observer that
  // accidentally creates a marker in a later directory cannot block that
  // later generation's own recovery. Keep the old fixed marker contract for
  // legacy ownerless/owner records and their existing diagnostics.
  const marker=path.join(lockDir,observed.owner?.recoverable!==undefined?'reclaim-'+observed.owner.token:'reclaim');
  const claimant={...owned(process.pid),token:crypto.randomUUID()};
  let fd;
  try{fd=fs.openSync(marker,'wx',0o600);}
  catch(error){
    if(error.code==='ENOENT')return false;
    if(error.code==='EINVAL'){
      // APFS can report EINVAL when another reclaimer retired this exact
      // directory. Do not hide a same-generation filesystem failure.
      if(!sameGeneration(observed,observe(lockDir)))return false;
    }
    if(error.code==='EEXIST')return existingReclaimer(lockDir,observed,marker);
    throw error;
  }
  try{fs.writeFileSync(fd,JSON.stringify(claimant));fs.fsyncSync(fd);}
  finally{fs.closeSync(fd);}
  const latest=observe(lockDir);
  if(!sameGeneration(observed,latest))return false;
  if(latest.owner){
    if(current(latest.owner))return false;
    if(latest.owner.recoverable===false)throw Error('interrupted Splash lifecycle lock at '+lockDir+'; inspect before retrying');
  }else if(Date.now()-observed.stat.mtimeMs<=OWNERLESS_GRACE_MS)return false;
  // A claimant owns only this generation. Retire the *whole* directory in
  // one rename; recursively removing the public lock path exposes an empty
  // directory which another waiter's rename can overwrite.
  // If an interruption makes this claimant ambiguous, leave its marker for
  // inspection. A live owner retires the marker with its own generation.
  retireLock(lockDir,claimant.token);return true;
}
async function acquireLock(dir,cancelled,deadline){
  directory(dir);const lockDir=path.join(dir,'lock'),staging=fs.mkdtempSync(path.join(dir,'.lock-'));
  const owner={...owned(process.pid),token:crypto.randomUUID(),recoverable:true};
  try{
    write(path.join(staging,'owner'),owner);
    while(true){
      if(cancelled())throw Error('session ended while waiting for Splash lifecycle lock');
      if(Date.now()>deadline)throw Error('Splash lifecycle lock timed out');
      const observed=observe(lockDir);
      if(observed){
        let isStale;
        try{isStale=stale(observed,lockDir);}
        catch(error){if(!sameGeneration(observed,observe(lockDir)))continue;throw error;}
        if(isStale&&reclaimStale(lockDir,observed))continue;
        await pause(LOCK_POLL_MS);continue;
      }
      // An in-progress rename can be observed as a generation change. A
      // populated current lock cannot be replaced by another directory.
      if(lockStat(lockDir)){await pause(LOCK_POLL_MS);continue;}
      try{fs.renameSync(staging,lockDir);}
      catch(error){if(['EEXIST','ENOTEMPTY','EBUSY'].includes(error.code)) {await pause(LOCK_POLL_MS);continue;}throw error;}
      return {
        setRecoverable(value){
          if(observe(lockDir)?.owner?.token!==owner.token)throw Error('Splash lifecycle lock ownership changed');
          write(path.join(lockDir,'owner'),{...owner,recoverable:value});owner.recoverable=value;
        },
        release(){
          if(!owner.recoverable)return;
          if(observe(lockDir)?.owner?.token===owner.token)retireLock(lockDir,owner.token);
        },
      };
    }
  }finally{fs.rmSync(staging,{recursive:true,force:true});}
}
class SplashLocks{
  constructor(root,cancelled){this.root=root;this.cancelled=cancelled;this.deadline=Date.now()+LOCK_TIMEOUT_MS;this.held=[];this.unknownChild=false;}
  async acquire(dir){this.held.push(await acquireLock(dir,this.cancelled,this.deadline));}
  async acquirePorts(ports){const dir=path.join(this.root,'.ports');directory(dir);for(const port of [...new Set(ports)].sort((a,b)=>a-b))await this.acquire(path.join(dir,String(port)));}
  markRecoverable(value){for(const lock of this.held)lock.setRecoverable(value);}
  release(){let error;for(const lock of this.held.reverse())try{lock.release();}catch(e){error??=e;}this.held=[];if(error)throw error;}
}
function assertPortAvailable(root,kind,port){
  for(const other of Object.keys(kinds)){
    if(other===kind)continue;
    const record=read(path.join(root,other,'server.json'));
    if(!record)continue;
    validateRecord(record,other);
    if(record.port!==port)continue;
    const stopping=phaseOf(record)==='draining';
    if((!(stopping&&record.drain.stopped)&&current(record.process))||liveLeases(record).length)
      throw Error('port '+port+' remains owned by another registered Splash runtime');
  }
}
module.exports={kinds,nativeModel,uuid,phaseOf,validateRecord,beginDrain,finishDrain,SplashLocks,assertPortAvailable,
  read,writeRecord,current,isAlive,owned,liveLeases,directory};
