'use strict';

// A readiness result is a receipt for one durable lease, not authority to
// trust an endpoint forever. Keep the immutable native generation separate
// from the mutable set of sibling leases; each admission re-reads its exact
// token and owner. The seal detects accidental/partial writes by private
// registry participants, not a hostile writer with access to that directory.
const fs=require('node:fs'),path=require('node:path');
const {digest}=require('./local-runtime-registry.js');
const {kinds,nativeModel,uuid,validateRecord}=require('./splash-registry.js');
const {identityAsync,alive,sameBirth}=require('./session-process.js');
const {MAX_STATUS_BYTES,readBounded,inspectNative}=require('./splash-endpoint.js');
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=v=>typeof v==='string'&&v.length>0&&!/[\0\r\n]/.test(v);
const proc=v=>object(v)&&Number.isSafeInteger(v.pid)&&v.pid>1&&v.pid<=2147483647&&text(v.stamp);
const sameProcess=(a,b)=>proc(a)&&proc(b)&&a.pid===b.pid&&a.stamp===b.stamp;
const port=v=>Number.isInteger(v)&&v>0&&v<=65535;
const positiveContext=v=>Number.isSafeInteger(v)&&v>0&&v<=1048576;
const immutableConfig=r=>({model:r.model,nativeModel:r.nativeModel||r.model,target:r.target,draft:r.draft,
  mmproj:r.mmproj||null,binary:r.binary,port:r.port});
const configSeal=r=>digest(immutableConfig(r));
function invalid(){throw Error('Splash lease or native endpoint identity cannot be verified');}

// Model and port are sealed by the selected plan; inspect the same canonical
// source paths the native helper acquired, without accepting the helper's
// output alone as evidence of the correct configuration.
function expectedBinding({kind,state,model,target,draft,binary,mmproj,port:listener,cap,token,owner}){
  if(!kinds[kind]?.includes(model)||!path.isAbsolute(state)||!port(listener)||!positiveContext(cap)||
    !uuid(token)||!proc(owner)||!text(binary))invalid();
  const root=fs.realpathSync(state);
  return {
    kind,root,model,port:listener,cap,token,owner:{pid:owner.pid,stamp:owner.stamp},
    configuration:configSeal({model,nativeModel:nativeModel(model),target:fs.realpathSync(target),
      draft:fs.realpathSync(draft),binary,port:listener,mmproj:mmproj?fs.realpathSync(mmproj):null}),
  };
}
function makeLeaseBinding(kind,root,record,token,owner){
  validateRecord(record,kind);
  if(record.phase!=='ready'||!text(record.recordSeal)||!uuid(token)||!proc(owner)||
    !record.leases.some(l=>l.token===token&&sameProcess(l.session,owner)))invalid();
  return {schema:1,kind,root,model:record.model,port:record.port,configuration:configSeal(record),
    process:{pid:record.process.pid,stamp:record.process.stamp},instance:record.instance,
    owner:{pid:owner.pid,stamp:owner.stamp}};
}
function validateReceipt(result,expected){
  const b=result?.binding;
  if(!object(result)||result.lease!==expected.token||result.model!==expected.model||
    result.url!==`http://127.0.0.1:${expected.port}`||!positiveContext(result.context)||result.context>expected.cap||
    !object(b)||b.schema!==1||b.kind!==expected.kind||b.root!==expected.root||b.model!==expected.model||
    b.port!==expected.port||b.configuration!==expected.configuration||!proc(b.process)||
    !text(b.instance)||!sameProcess(b.owner,expected.owner))invalid();
  // Freeze copies of the process evidence, never a mutable response object.
  return Object.freeze({...result,binding:Object.freeze({...b,process:Object.freeze({...b.process}),owner:Object.freeze({...b.owner})})});
}
async function safeJson(file,signal){
  // The registry publishes with an atomic rename. Open that inode without
  // following a substituted leaf symlink/FIFO, read at most the existing
  // 8 MiB status budget, and reject in-place truncation or mutation.
  const flags=fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW;
  const handle=await fs.promises.open(file,flags);
  try{
    const before=await handle.stat();
    if(!before.isFile()||before.size>MAX_STATUS_BYTES||before.size<=0)invalid();
    const content=await readBounded(handle,MAX_STATUS_BYTES,signal);
    const after=await handle.stat();
    if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||
      before.mtimeMs!==after.mtimeMs||(before.ctimeMs!==after.ctimeMs&&before.nlink===after.nlink))invalid();
    return JSON.parse(content);
  }finally{await handle.close();}
}
async function readLease(result,signal){
  if(signal?.aborted)invalid();
  const b=result.binding,dir=path.join(b.root,b.kind);
  // Canonical state directories are part of the receipt. Do not follow a
  // replaced kind/root alias into another registry after readiness.
  if(await fs.promises.realpath(dir)!==dir)invalid();
  const record=await safeJson(path.join(dir,'server.json'),signal);
  validateRecord(record,b.kind);
  if(record.phase!=='ready'||!text(record.recordSeal)||record.model!==b.model||record.port!==b.port||record.instance!==b.instance||
    configSeal(record)!==b.configuration||!sameProcess(record.process,b.process)||
    !record.leases.some(l=>l.token===result.lease&&sameProcess(l.session,b.owner)))invalid();
  const [native,owner]=await Promise.all([identityAsync(b.process.pid,signal),identityAsync(b.owner.pid,signal)]);
  if(signal?.aborted||!alive(native)||!sameBirth(b.process,native)||!alive(owner)||!sameBirth(b.owner,owner))invalid();
  return record;
}
// A synchronous composed provider still receives a direct native URL. Check
// its exact committed receipt at handoff; do not change its documented URL
// or pretend an external client's future connections run through our gate.
async function verifyResultFile(file,args){
  const [token,kind,state,model,listener,cap,ownerPid,target,draft,binary,mmproj]=args;
  const owner=await identityAsync(Number(ownerPid));
  if(!alive(owner))invalid();
  const expected=expectedBinding({token,kind,state,model,target,draft,binary,mmproj,port:Number(listener),cap:Number(cap),owner});
  const result=validateReceipt(await safeJson(file),expected);
  const record=await readLease(result);
  if(!await inspectNative(record,true))invalid();
  await readLease(result);
  process.stdout.write(String(result.context));
}
if(require.main===module){
  const [operation,file,...args]=process.argv.slice(2);
  Promise.resolve().then(()=>{
    if(operation!=='verify-result')invalid();
    return verifyResultFile(file,args);
  }).catch(error=>{console.error('Splash lease: '+error.message);process.exitCode=1;});
}
module.exports={expectedBinding,makeLeaseBinding,validateReceipt,readLease,safeJson};
