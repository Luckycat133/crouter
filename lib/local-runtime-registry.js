'use strict';
// Durable private ownership and locking for the registry-backed local models.
// A record seal detects accidental/partial state changes, not hostile writers
// with access to this user's private directory.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {identity, alive, sameBirth, pause} = require('./session-process.js');
const {MAX_REGISTRY_BYTES,readJsonSync}=require('./registry-snapshot.js');
const KEY = /^(?:mlx-vlm|llama-cpp|splash|bonsai)-[a-f0-9]{24}$/;
const LOCK_TIMEOUT_MS = 1100000;
const DRAIN_POLLS = 100, DRAIN_INTERVAL_MS = 100;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
const without = (value,key) => Object.fromEntries(Object.entries(value).filter(([name])=>name!==key));
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const modelKey = p => p.provider+'-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
const validIdentity = p => object(p) && Number.isSafeInteger(p.pid) && p.pid>1 && p.pid<=2147483647 && typeof p.stamp==='string' && p.stamp.length>0;
const validToken = token => typeof token==='string' && token.length>0;
const uuid = token => typeof token==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(token);
const validPort = port => Number.isInteger(port) && port>0 && port<=65535;
const phaseOf = r => r.phase===undefined ? (r.verified?'ready':'starting') : r.phase;
function read(file) {
  try {
    return readJsonSync(file);
  } catch(error) { if(error.code==='ENOENT')return null;throw error; }
}
function write(file,value) {
  const tmp=file+'.'+crypto.randomUUID(),bytes=Buffer.from(JSON.stringify(value));
  if(bytes.length>MAX_REGISTRY_BYTES)throw Error('local registry record is too large');
  try {
    const fd=fs.openSync(tmp,'wx',0o600);
    try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}
    finally {fs.closeSync(fd);}
    fs.renameSync(tmp,file);
  } finally {try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
function writeRecord(file,r) { r.recordSeal=digest(without(r,'recordSeal'));write(file,r); }
function invalidRecord() {throw new Error('local record binding or process identity changed; existing state left untouched');}
function validateRecord(r,key,fresh=null) {
  const p=r?.plan;
  if(!object(r)||r.schema!==1||r.key!==key||!object(p)||p.schema!==1||
    !['mlx-vlm','llama-cpp','splash','bonsai'].includes(p.provider)||
    !['mlx-vlm','llama-cpp','splash'].includes(p.backend)||
    (p.provider==='bonsai'?p.backend==='splash':p.provider!==p.backend)||
    typeof p.id!=='string'||!p.id||typeof p.binding!=='string'||p.binding!==digest(without(p,'binding'))||
    modelKey(p)!==key||!validPort(p.nativePort)||!validPort(p.adapterPort)||p.nativePort===p.adapterPort||
    r.recordSeal!==digest(without(r,'recordSeal'))||!validIdentity(r.native)||
    (r.adapter!==null&&!validIdentity(r.adapter))||(p.backend==='splash'&&r.adapter!==null)||
    (r.adapter&&r.adapter.pid===r.native.pid)||typeof r.verified!=='boolean'||!Array.isArray(r.leases)||
    r.leases.some(l=>!object(l)||!validToken(l.token)||!validIdentity(l.session))||
    new Set(r.leases.map(l=>l.token)).size!==r.leases.length)invalidRecord();
  const phase=phaseOf(r);
  if(phase==='ready'){
    if(!r.verified||(p.backend!=='splash'&&!r.adapter)||r.drain!==undefined||r.startup!==undefined)invalidRecord();
  }else if(phase==='starting'){
    if(r.verified||r.leases.length||r.drain!==undefined||
      (r.phase!==undefined&&(!object(r.startup)||!uuid(r.startup.token)||!validIdentity(r.startup.session))))invalidRecord();
  }else if(phase==='draining'){
    const d=r.drain;
    if(r.leases.length||r.startup!==undefined||!object(d)||(d.token!==null&&!validToken(d.token))||
      typeof d.adapterStopped!=='boolean'||typeof d.nativeStopped!=='boolean'||
      (!r.adapter&&!d.adapterStopped)||(d.nativeStopped&&!d.adapterStopped))invalidRecord();
  }else invalidRecord();
  if(fresh&&(p.binding!==fresh.binding||canonical(p)!==canonical(fresh)))throw new Error('another local profile owns this model runtime');
}
// One portable ps snapshot makes PID, birth and zombie state coherent. A
// missing snapshot is NOT proof of exit if the OS still reports a process.
function current(record) {
  if(!validIdentity(record))throw new Error('local process identity cannot be verified; existing process left untouched');
  const found=identity(record.pid);
  if(found){
    if(!sameBirth(record,found))throw new Error('local process identity cannot be verified; existing process left untouched');
    return alive(found)?found:null;
  }
  try{process.kill(record.pid,0);}catch(error){if(error.code==='ESRCH')return null;}
  throw new Error('local process identity cannot be verified; existing process left untouched');
}
function isAlive(record) {
  if(!record)return false;
  const found=identity(record.pid);
  return alive(found)&&sameBirth(record,found);
}
function owned(pid, parent=null) {
  const found=identity(pid);
  if(!alive(found)||(parent!==null&&found.parent!==parent))throw new Error('local process ownership cannot be verified');
  return {pid,stamp:found.stamp};
}
function liveLeases(r) {return r.leases.filter(l=>Boolean(current(l.session)));}
// Keep the original 100*100ms graceful termination budget for each process.
// Never force termination and never signal a PID reused after verified exit.
async function stopOwned(record, drainingMessage='local backend is still draining; not forcing termination') {
  if(!record||!current(record))return;
  try{process.kill(record.pid,'SIGTERM');}
  catch(error){if(error.code==='ESRCH')return;throw error;}
  for(let i=0;i<DRAIN_POLLS;i++){
    const found=identity(record.pid);
    if(found&&(!sameBirth(record,found)||!alive(found)))return;
    if(!found&&!current(record))return;
    await pause(DRAIN_INTERVAL_MS);
  }
  const found=identity(record.pid);
  if(found&&(!sameBirth(record,found)||!alive(found)))return;
  if(!found&&!current(record))return;
  throw new Error(drainingMessage);
}
function makeDrain(r,token) {
  return {...without(r,'startup'),phase:'draining',leases:[],drain:{token,adapterStopped:r.adapter===null,nativeStopped:false}};
}
async function finishDrain(file,r) {
  // Verify all remaining registered births before touching either process.
  // Once a process has been observed stopped, its durable progress flag
  // prevents a later retry from investigating a reused PID.
  if(!r.drain.adapterStopped)current(r.adapter);
  if(!r.drain.nativeStopped)current(r.native);
  for(const part of ['adapter','native']){
    const stopped=part+'Stopped';
    if(r.drain[stopped])continue;
    await stopOwned(r[part]);r.drain[stopped]=true;writeRecord(file,r);
  }
  fs.rmSync(file,{force:true});
}
function directory(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(!fs.lstatSync(dir).isDirectory())throw new Error('invalid local registry directory');
}
function retireLock(final,token) {
  // Rename the complete directory out of the way before deleting it. No
  // contender can ever observe an empty lock directory during removal.
  const retired=final+'.retired-'+token+'-'+crypto.randomUUID();
  fs.renameSync(final,retired);
  fs.rmSync(retired,{recursive:true,force:true});
}
function lockOwner(final) {
  try{if(!fs.lstatSync(final).isDirectory())throw new Error('unverifiable local lifecycle lock; inspect its private state');}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  const owner=read(path.join(final,'owner'));
  if(!owner)return null;
  if(!validIdentity(owner)||!uuid(owner.token)||
    (owner.recoverable!==undefined&&typeof owner.recoverable!=='boolean'))throw new Error('unverifiable local lifecycle lock; inspect its private state');
  return owner;
}
function recoverLock(final,previous) {
  if(previous.recoverable!==true)throw new Error('interrupted local lifecycle lock; inspect its private state before retrying');
  // One contender may reclaim a verified dead, recoverable owner. Recheck
  // its exact token after claiming a marker; never rename a later lock.
  const claim=path.join(final,'.recover-'+previous.token);
  try{fs.mkdirSync(claim,{mode:0o700});}
  catch(error){
    if(error.code==='ENOENT')return false;
    if(error.code!=='EEXIST')throw error;
    const reaper=read(path.join(claim,'owner'));
    if(reaper&&!current(reaper))throw new Error('interrupted local lock recovery; inspect its private state before retrying');
    // The marker may have just been made. If its owner publication has been
    // interrupted, fail closed rather than unlinking another claimant's lock.
    if(!reaper){try{if(Date.now()-fs.statSync(claim).mtimeMs>5000)throw new Error('unverifiable local lock recovery; inspect its private state');}catch(e){if(e.code!=='ENOENT')throw e;}}
    return false;
  }
  let retired=false;
  try{
    write(path.join(claim,'owner'),owned(process.pid));
    const latest=lockOwner(final);
    if(!latest||latest.token!==previous.token)return false;
    if(current(latest))return false;
    if(latest.recoverable!==true)throw new Error('interrupted local lifecycle lock; inspect its private state before retrying');
    retireLock(final,latest.token);retired=true;return true;
  }finally{if(!retired)fs.rmSync(claim,{recursive:true,force:true});}
}
async function acquireLock(dir,cancelled,deadline) {
  directory(dir);
  const final=path.join(dir,'lock'),temp=fs.mkdtempSync(path.join(dir,'.lock-'));
  const owner={...owned(process.pid),token:crypto.randomUUID(),recoverable:true};
  try{
    write(path.join(temp,'owner'),owner);
    while(true){
      if(cancelled())throw new Error('local session ended while waiting for lifecycle lock');
      if(Date.now()>deadline)throw new Error('local lifecycle lock timed out');
      try{
        // POSIX rename cannot replace a published, non-empty directory.
        if(fs.existsSync(final)){const error=new Error('lock exists');error.code='EEXIST';throw error;}
        fs.renameSync(temp,final);
        return {
          setRecoverable(value) {
            if(lockOwner(final)?.token!==owner.token)throw new Error('local lifecycle lock ownership changed');
            // If publication fails while marking unsafe, never start a child.
            // If publication fails while marking safe, retain the unsafe lock.
            const next={...owner,recoverable:value};
            write(path.join(final,'owner'),next);owner.recoverable=value;
          },
          release() {
            if(!owner.recoverable)return; // a child may not have been registered
            if(lockOwner(final)?.token===owner.token)retireLock(final,owner.token);
          },
        };
      }catch(error){
        if(!['EEXIST','ENOTEMPTY','EINVAL','EBUSY'].includes(error.code))throw error;
        const previous=lockOwner(final);
        if(!previous){
          if(fs.existsSync(final)){await pause(20);if(!lockOwner(final)&&fs.existsSync(final))throw new Error('unverifiable local lifecycle lock; inspect its private state');}
          continue;
        }
        // The previous owner can exit normally between reading its record
        // and checking its birth. Re-read the token before trying recovery.
        let priorLive;
        try{priorLive=current(previous);}
        catch(error){if(lockOwner(final)?.token!==previous.token)continue;throw error;}
        if(!priorLive){
          const latest=lockOwner(final);
          if(!latest||latest.token!==previous.token)continue;
          if(recoverLock(final,latest))continue;
        }
        await pause(100);
      }
    }
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
function ports(p) {return (p.backend==='splash'?[p.nativePort]:[p.nativePort,p.adapterPort]).sort((a,b)=>a-b);}
class RegistryLocks {
  constructor(root,cancelled){this.root=root;this.cancelled=cancelled;this.deadline=Date.now()+LOCK_TIMEOUT_MS;this.held=[];this.unknownChild=false;}
  async acquire(dir){this.held.push(await acquireLock(dir,this.cancelled,this.deadline));}
  async acquirePorts(p){
    const dir=path.join(this.root,'.ports');directory(dir);
    // All operations take their model lock first, then the same sorted
    // port order. Independent listener sets can still load concurrently.
    for(const port of ports(p))await this.acquire(path.join(dir,String(port)));
  }
  markRecoverable(value){for(const lock of this.held)lock.setRecoverable(value);}
  release(){
    let failure;
    for(const lock of this.held.reverse())try{lock.release();}catch(error){failure??=error;}
    this.held=[];
    if(failure)throw failure;
  }
}
function assertPortsAvailable(root,p,key) {
  const wanted=ports(p);
  for(const entry of fs.readdirSync(root,{withFileTypes:true})){
    if(!KEY.test(entry.name)||entry.name===key)continue;
    if(!entry.isDirectory())throw new Error('invalid local registry directory');
    const r=read(path.join(root,entry.name,'server.json'));
    if(r===null)continue;
    // Records are atomic and overlapping ports are locked by this caller.
    // An unreadable/unverifiable reservation is not an available port.
    validateRecord(r,entry.name);
    const overlapping=ports(r.plan).find(port=>wanted.includes(port));
    if(overlapping===undefined)continue;
    const draining=phaseOf(r)==='draining';
    const liveNative=!(draining&&r.drain.nativeStopped)&&Boolean(current(r.native));
    const liveAdapter=Boolean(r.adapter)&&!(draining&&r.drain.adapterStopped)&&Boolean(current(r.adapter));
    if(liveNative||liveAdapter||liveLeases(r).length)throw new Error('port '+overlapping+' remains owned by another registered local runtime');
  }
}
module.exports={KEY,canonical,without,digest,modelKey,phaseOf,read,write,writeRecord,validateRecord,current,isAlive,owned,liveLeases,stopOwned,
  makeDrain,finishDrain,directory,retireLock,RegistryLocks,assertPortsAvailable};
