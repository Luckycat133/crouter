'use strict';
// Private local/Splash session ownership. A PID alone never authorizes a signal.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {runInspection,runInspectionSync,inspectionWindow} = require('./process-inspection.js');
const {performance}=require('node:perf_hooks');
const {setTimeout:delay}=require('node:timers/promises');
const STOP_TIMEOUT_MS = 15000;
const POLL_MS = 50;
const MAX_RECORD_BYTES = 65536;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const psEnv = {...process.env, LC_ALL:'C', LANG:'C'};

function pidNumber(value) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 1 || Number(value) > 2147483647) {
    throw new Error('invalid session process identity');
  }
  return Number(value);
}
const identityArgs = pid => ['-p',String(pid),'-o','ppid=','-o','stat=','-o','lstart='];
function parseIdentity(pid, text) {
  const fields = /^(\d+)\s+(\S+)\s+(.+)$/.exec(text.trim());
  return fields ? {pid:Number(pid),parent:Number(fields[1]),state:fields[2],stamp:fields[3].trim()} : null;
}
const MAX_IDENTITY_BYTES=1024*1024;
function identity(pid,{expiresAt}={}) {
  const expiry=Math.min(expiresAt??Infinity,performance.now()+STOP_TIMEOUT_MS);
  const result=runInspectionSync('ps',identityArgs(pid),{env:psEnv,timeoutMs:STOP_TIMEOUT_MS,expiresAt:expiry,maxBytes:MAX_IDENTITY_BYTES});
  const info=result.error?null:parseIdentity(pid,result.stdout);
  return performance.now()>=expiry?null:info;
}
// Keep the existing ps birth-format and 15-second per-inspection bound,
// but cancellation must reap the exact read-only helper before returning.
async function identityAsync(pid,signal,{expiresAt}={}) {
  const expiry=Math.min(expiresAt??Infinity,performance.now()+STOP_TIMEOUT_MS);
  const result=await runInspection('ps',identityArgs(pid),{env:psEnv,signal,timeoutMs:STOP_TIMEOUT_MS,expiresAt:expiry,maxBytes:MAX_IDENTITY_BYTES});
  const info=result.error?null:parseIdentity(pid,result.stdout);
  return signal?.aborted||performance.now()>=expiry?null:info;
}
const commandArgs=pid=>['-ww','-p',String(pid),'-o','command='];
async function inspectProcessCommand(pid,{signal,expiresAt,timeoutMs=STOP_TIMEOUT_MS}={}){
  const result=await runInspection('ps',commandArgs(pid),{env:psEnv,signal,expiresAt,timeoutMs,maxBytes:65536});
  return result.error?'':result.stdout;
}
function alive(info) { return Boolean(info && !info.state.startsWith('Z')); }
function sameBirth(record, current) { return Boolean(current && record.stamp === current.stamp); }
function parentAlive(parent, stamp) {
  const current = identity(parent);
  return alive(current) && current.stamp === stamp;
}
function requireCallerParent(value) {
  const pid = pidNumber(value);
  const current = identity(pid);
  if (process.ppid !== pid || !alive(current)) throw new Error('local session parent ownership cannot be verified');
  return current;
}
function requireDirectory(directory) {
  if (!path.isAbsolute(directory) || !fs.lstatSync(directory).isDirectory()) throw new Error('invalid session directory');
}
function atomic(file, value) {
  const tmp = file + '.' + crypto.randomUUID(), claim = file + '.publishing';
  // Serialize publication without replacing an existing identity, even if
  // two children accidentally try to claim the same private session path.
  fs.mkdirSync(claim,{mode:0o700});
  try {
    if (fs.existsSync(file)) throw new Error('session record already exists: '+path.basename(file));
    fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600, flag:'wx'});
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { fs.rmdirSync(claim); }
  }
}
function readRecord(directory, filename, optional = false) {
  const file = path.join(directory, filename);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error(`invalid session ${filename} record`);
  const value = JSON.parse(fs.readFileSync(file,'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid session ${filename} record`);
  return value;
}
function makeRecord(child, parent, role) {
  if (!alive(child) || child.parent !== parent.pid || child.pid === parent.pid || !child.stamp) {
    throw new Error(`session ${role} ownership cannot be verified`);
  }
  return {pid:child.pid,parent:parent.pid,stamp:child.stamp,parentStamp:parent.stamp,role};
}
function checkRecord(raw, role, parent, {legacy = false} = {}) {
  const pid = pidNumber(raw.pid);
  // Old live sessions wrote pid/stamp (and sometimes parent). They can be
  // stopped only by the still-live direct caller parent, never via a guess.
  const recordedParent = legacy && raw.parent === undefined ? parent.pid : pidNumber(raw.parent);
  const parentStamp = legacy && raw.parentStamp === undefined ? parent.stamp : raw.parentStamp;
  const recordedRole = legacy && raw.role === undefined ? role : raw.role;
  if (pid === parent.pid || recordedParent !== parent.pid || parentStamp !== parent.stamp || recordedRole !== role ||
      typeof raw.stamp !== 'string' || !raw.stamp) {
    throw new Error(`session ${role} process identity changed or cannot be verified; left untouched`);
  }
  return {pid,parent:recordedParent,stamp:raw.stamp,parentStamp,role};
}
function registerChild(directory, role, pidArg, parentArg) {
  requireDirectory(directory);
  if (fs.existsSync(path.join(directory,'cancelled'))) throw new Error('session was cancelled before child registration');
  if (!['worker','gate','adapter'].includes(role)) throw new Error('invalid session child role');
  const parent = requireCallerParent(parentArg), pid = pidNumber(pidArg);
  if (pid === process.pid) throw new Error('session registration cannot claim the registration helper itself');
  const record = makeRecord(identity(pid), parent, role);
  atomic(path.join(directory, role+'.json'), record);
  return record;
}
function verifyWorker(directory, parent, workerArg) {
  requireDirectory(directory);
  const raw = readRecord(directory, 'worker.json', true);
  if (!raw) throw new Error('local startup worker registration missing; ownership cannot be verified');
  const record = checkRecord(raw, 'worker', parent);
  if (record.pid === process.pid || (workerArg !== undefined && record.pid !== pidNumber(workerArg))) throw new Error('local startup worker ownership cannot be verified');
  const current = identity(record.pid);
  if (!alive(current) || !sameBirth(record, current) || current.parent !== parent.pid) throw new Error('local startup worker ownership cannot be verified');
  return record;
}
// The parent's independently registered gate child must match this exact
// process before owner publication; a sibling cannot race to claim its worker.
function gateRegistered(directory, owner) {
  const raw = readRecord(directory,'gate.json',true);
  if (!raw) return false;
  const record = checkRecord(raw,'gate',{pid:owner.parent,stamp:owner.parentStamp});
  if (record.pid !== owner.pid || record.stamp !== owner.stamp) throw new Error('session gate registration identity changed; left untouched');
  return true;
}
function verifyWorkerForBootstrap(directory, parentArg) {
  const parent = identity(pidNumber(parentArg));
  if (!alive(parent)) throw new Error('local session parent disappeared before worker registration');
  return verifyWorker(directory,parent);
}
function workerAlive(record) {
  const current = identity(record.pid);
  return alive(current) && sameBirth(record, current);
}
function missingOrUnverified(record, current) {
  if (current) return false;
  try { process.kill(record.pid, 0); }
  catch(error) { if (error.code === 'ESRCH') return true; }
  throw new Error(`session ${record.role} process identity cannot be verified; left untouched`);
}
// Once a verified process exits, a reused PID is no longer ours; never signal
// it again. The shared deadline bounds an entire parent-side stop operation.
async function stopOwned(record, deadline, {directChild = false,expiresAt} = {}) {
  const scope=inspectionWindow({deadline,expiresAt});
  const lookup=()=>identityAsync(record.pid,scope.signal,{expiresAt:scope.expiresAt});
  try{
    let current=await lookup();
    if (missingOrUnverified(record,current)) return;
    if (!sameBirth(record,current)||(directChild&&current.parent!==record.parent)) {
      throw new Error(`session ${record.role} process identity changed; left untouched`);
    }
    if (!alive(current)) return;
    if(scope.expired())throw Error(`session ${record.role} cleanup deadline expired before identity was verified; left untouched`);
    try {process.kill(record.pid,'SIGTERM');}
    catch(error){if(error.code==='ESRCH')return;throw error;}
    while(!scope.expired()){
      current=await lookup();
      if(current&&(!sameBirth(record,current)||!alive(current)))return;
      if(scope.expired())break;
      if(missingOrUnverified(record,current))return;
      try{await delay(Math.max(1,Math.ceil(scope.remaining(POLL_MS))),undefined,{signal:scope.signal});}catch{break;}
    }
    // Never prolong the shared deadline with a new unbounded ps command.
    // A verified exit or ESRCH is sufficient, but not a new signal permit.
    try{process.kill(record.pid,0);}catch(error){if(error.code==='ESRCH')return;throw error;}
    throw new Error(`session ${record.role} process is still cleaning up; its directory was preserved`);
  }finally{scope.close();}
}
function verifyOwnerCommand(record, script, directory, expiresAt) {
  const current = identity(record.pid,{expiresAt});
  if (missingOrUnverified(record,current)) return;
  if (!sameBirth(record,current)) throw new Error('session gate process identity cannot be verified; left untouched');
  if (!alive(current)) return;
  const result=runInspectionSync('ps',commandArgs(record.pid),{env:psEnv,timeoutMs:STOP_TIMEOUT_MS,expiresAt,maxBytes:MAX_IDENTITY_BYTES});
  if(result.error)throw Error('session gate command identity cannot be verified; left untouched');
  const commandLine=result.stdout;
  if (!['serve','wait'].some(operation => commandLine.includes(path.resolve(script)+' '+operation+' '+directory+' '))) {
    throw new Error('session gate process identity changed; left untouched');
  }
}
async function stopSession(directory, script) {
  requireDirectory(directory);
  const parent = requireCallerParent(process.ppid);
  const owner = readRecord(directory,'owner.json',true);
  const registeredGate = readRecord(directory,'gate.json',true);
  const registeredWorker = readRecord(directory,'worker.json',true);
  const gate = owner ? checkRecord(owner,'gate',parent,{legacy:true}) :
    registeredGate ? checkRecord(registeredGate,'gate',parent) : null;
  const worker = registeredWorker ? checkRecord(registeredWorker,'worker',parent,{legacy:true}) : null;
  if (owner && registeredGate) {
    const registered = checkRecord(registeredGate,'gate',parent);
    if (registered.pid !== gate.pid || registered.stamp !== gate.stamp) throw new Error('session gate registration identity changed; left untouched');
  }
  const expiresAt = performance.now() + STOP_TIMEOUT_MS;
  // Do not even publish a cooperative cancel marker if a live record cannot
  // be verified as this parent's child. Recheck again immediately at signal.
  for (const record of [gate,worker]) {
    if (!record) continue;
    const current = identity(record.pid,{expiresAt});
    if (!missingOrUnverified(record,current) && (!sameBirth(record,current) || current.parent !== record.parent)) {
      throw new Error(`session ${record.role} process identity cannot be verified; left untouched`);
    }
  }
  if (gate && owner) verifyOwnerCommand(gate,script,directory,expiresAt);
  if (gate || worker) {
    // Cooperative cancellation also prevents a just-starting child from
    // acquiring resources while its parent verifies and signals the PID.
    try { fs.writeFileSync(path.join(directory,'cancelled'),'',{mode:0o600,flag:'wx'}); }
    catch(error) { if(error.code!=='EEXIST')throw error; }
  }
  if (gate) await stopOwned(gate,Infinity,{directChild:true,expiresAt});
  // A gate may be killed, fail before publication, or exit before cleaning
  // its worker. The original parent always verifies and reaps that worker too.
  if (worker) await stopOwned(worker,Infinity,{directChild:true,expiresAt});
}

module.exports = {STOP_TIMEOUT_MS, POLL_MS, pidNumber, identity, identityAsync, inspectProcessCommand, alive, sameBirth, parentAlive,
  requireCallerParent, requireDirectory, atomic, readRecord, makeRecord, checkRecord, missingOrUnverified, registerChild,
  verifyWorker, verifyWorkerForBootstrap, gateRegistered, workerAlive, stopOwned, stopSession, pause};
