'use strict';
// Derived catalog snapshots, not credential state. Readers bind exact bytes
// to the current scope and age. A short private publication claim prevents
// old in-flight refreshes from overwriting newer complete snapshots.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {performance}=require('node:perf_hooks');
const {setTimeout:delay}=require('node:timers/promises');
const {directory,snapshot,stageFile,discard,sameFile} = require('./credential-registry.js');
const {scopeKey,usableScope} = require('./catalog-scope.js');
const {normalizeModels} = require('./catalog-models.js');
const {MAX_BYTES,parseCatalogJson,checkCancelled} = require('./catalog-transport.js');
const TTL=86400000;
const MAX_REJECTIONS=32, REJECTION_BYTES=16384;
const missing=error=>error.code==='ENOENT';
function rawSnapshot(file) {
  if(!directory(path.dirname(file)))return null;
  const snap=snapshot(file,MAX_BYTES);
  return snap.bytes===null?null:parseCatalogJson(snap.bytes);
}
function validSnapshot(cached,now) {
  return cached && cached.schema_version===2 && typeof cached.scope==='string' && /^[a-f0-9]{64}$/.test(cached.scope) &&
    Array.isArray(cached.models) && Number.isSafeInteger(cached.fetched_at) && cached.fetched_at>0 && cached.fetched_at<=now;
}
function rejectionFile(file){return file+'.rejected.json';}
function readRejections(file){
  const saved=snapshot(rejectionFile(file),REJECTION_BYTES).bytes;
  if(saved===null)return new Map();
  const value=parseCatalogJson(saved);
  if(!value||value.schema_version!==1||!Array.isArray(value.entries)||value.entries.length>MAX_REJECTIONS)throw new Error('invalid catalog rejection marker');
  const result=new Map();
  for(const row of value.entries){
    if(!row||typeof row.scope!=='string'||!/^[a-f0-9]{64}$/.test(row.scope)||!Number.isSafeInteger(row.started_at)||row.started_at<=0||![401,403].includes(row.status)||result.has(row.scope))throw new Error('invalid catalog rejection marker');
    result.set(row.scope,row);
  }
  return result;
}
function rejectedSnapshot(file,cached){
  try{const marker=readRejections(file).get(cached.scope);return Boolean(marker&&marker.started_at>=cached.fetched_at);}
  catch(_){return true;} // unknown auth-freshness state is not fresh authority
}
function readCatalogCache(options) {
  const {cacheFile,now=Date.now(),allowStale=false,accountLive,passiveMatch,passiveExcluded=[]}=options;
  if(!cacheFile||accountLive||passiveMatch===false||!usableScope(options))return null;
  try {
    const cached=rawSnapshot(cacheFile);
    if(!validSnapshot(cached,now)||cached.scope!==scopeKey(options))return null;
    const stale=now-cached.fetched_at>=TTL||rejectedSnapshot(cacheFile,cached);
    if(stale&&!allowStale)return null;
    const excluded=new Set(passiveExcluded);
    const models=normalizeModels(cached.models).filter(model=>!excluded.has(model.id));
    return models.length?{schema_version:2,scope:cached.scope,fetched_at:cached.fetched_at,models,source:'cache',stale}:null;
  }catch(_){return null;}
}
function catalogBytes(value) {
  const bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
  if(bytes.length>MAX_BYTES)throw new Error('normalized catalog too large');
  return bytes;
}
function regularDestination(file) {
  try {
    const st=fs.lstatSync(file,{bigint:true});
    if(!st.isFile()||st.nlink!==1n)throw new Error('invalid catalog cache destination');
    return st;
  }catch(error){if(missing(error))return null;throw error;}
}
function sameDestination(left,right){
  return left===null?right===null:sameFile(left,right)&&left.size===right.size&&left.mtimeNs===right.mtimeNs&&left.ctimeNs===right.ctimeNs;
}
function writeBytes(file,bytes,expected) {
  directory(path.dirname(file),true);
  const before=regularDestination(file);
  if(expected!==undefined&&!sameDestination(expected,before))throw new Error('catalog cache destination changed');
  const staged=stageFile(file,bytes);
  try {
    if(!sameDestination(before,regularDestination(file)))throw new Error('catalog cache destination changed');
    fs.renameSync(staged.temp,file);
  } finally {discard(staged.temp);}
}
function atomicJson(file,value) { writeBytes(file,catalogBytes(value)); }
// A symlink is an intentional atomic *claim marker*, not a data path: its
// target encodes a PID and random identity and is never followed. This avoids
// an incompletely published owner record if a cache helper is killed. A dead
// owner's claim can be retired by one competing reaper; an active/PID-reused
// owner is never displaced. Cache data itself must be a regular private file.
function readClaim(lock) {
  const stat=fs.lstatSync(lock,{bigint:true});
  if(!stat.isSymbolicLink())throw new Error('invalid catalog writer claim');
  const tag=fs.readlinkSync(lock),match=/^catalog-(\d+)-([a-f0-9]{32})$/.exec(tag);
  if(!match||!Number.isSafeInteger(Number(match[1]))||Number(match[1])<=1||!sameFile(stat,fs.lstatSync(lock,{bigint:true})))throw new Error('invalid catalog writer claim');
  return {stat,tag,pid:Number(match[1]),token:match[2]};
}
function retireDeadClaim(lock) {
  let previous;
  try{previous=readClaim(lock);}catch(error){if(missing(error))return true;throw error;}
  try{process.kill(previous.pid,0);return false;}catch(error){if(error.code!=='ESRCH')return false;}
  const reaper=lock+'.reap-'+previous.token;
  try{fs.mkdirSync(reaper,{mode:0o700});}catch(error){if(error.code==='EEXIST')return false;throw error;}
  try{
    let current;
    try{current=readClaim(lock);}catch(error){if(missing(error))return true;throw error;}
    if(!sameFile(previous.stat,current.stat)||previous.tag!==current.tag)return false;
    fs.unlinkSync(lock);return true;
  }finally{fs.rmdirSync(reaper);}
}
async function withPublicationClaim(file,callback,signal) {
  directory(path.dirname(file),true);
  const lock=file+'.publishing',tag=`catalog-${process.pid}-${crypto.randomBytes(16).toString('hex')}`;
  const deadline=performance.now()+250;
  for(;;){
    checkCancelled(signal);
    try{fs.symlinkSync(tag,lock);break;}
    catch(error){
      if(error.code!=='EEXIST')throw error;
      const retired=retireDeadClaim(lock);
      const left=deadline-performance.now();
      if(left<=0)throw new Error('catalog cache publication is busy');
      if(retired)continue;
      try{await delay(Math.min(left,25),undefined,{signal});}catch(error){checkCancelled(signal);throw error;}
    }
  }
  const owned=readClaim(lock);
  if(owned.tag!==tag)throw new Error('catalog writer claim changed');
  try{return callback();}
  finally{
    const actual=readClaim(lock);
    if(!sameFile(owned.stat,actual.stat)||actual.tag!==tag)throw new Error('catalog writer claim changed; left untouched');
    fs.unlinkSync(lock);
  }
}
async function publishCatalogCache(file,result,{signal,bytes=catalogBytes(result)}={}) {
  checkCancelled(signal);
  return withPublicationClaim(file,()=>{
    checkCancelled(signal);
    const before=regularDestination(file);
    // Compare start times across processes and scopes. A slow account-A GET
    // cannot evict a subsequently started account-B refresh. Equal clocks
    // cannot establish a newer writer, so keep the complete current snapshot.
    let current;
    try{current=rawSnapshot(file);}catch(_){current=null;}
    if(validSnapshot(current,Date.now())&&current.fetched_at>=result.fetched_at){
      try{if(normalizeModels(current.models).length)return false;}catch(_){}
    }
    writeBytes(file,bytes,before);
    // A verified success can repair corrupted regular derived status data;
    // a linked/nonregular destination remains untouched and cannot be fresh.
    try{readRejections(file);}catch(_){writeBytes(rejectionFile(file),Buffer.from('{"schema_version":1,"entries":[]}\n'));}
    return true;
  },signal);
}
async function recordCatalogRejection(file,key,startedAt,status,signal){
  checkCancelled(signal);
  if(![401,403].includes(status)||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||!Number.isSafeInteger(startedAt)||startedAt<=0)return;
  return withPublicationClaim(file,()=>{
    checkCancelled(signal);
    regularDestination(file);
    const markerPath=rejectionFile(file),before=regularDestination(markerPath);
    // A rejection cannot repair unknown auth-freshness state. Leave a
    // malformed marker fail-closed until a verified success supersedes it.
    const markers=readRejections(file);
    const previous=markers.get(key);
    if(previous&&previous.started_at>=startedAt)return;
    markers.set(key,{scope:key,started_at:startedAt,status});
    let current;
    try{current=rawSnapshot(file);}catch(_){current=null;}
    // Keep the current snapshot's rejection even after many account changes.
    const sorted=[...markers.values()].sort((a,b)=>b.started_at-a.started_at);
    const entries=sorted.slice(0,MAX_REJECTIONS);
    const active=markers.get(current?.scope);
    if(active&&!entries.some(row=>row.scope===active.scope))entries[entries.length-1]=active;
    writeBytes(markerPath,Buffer.from(JSON.stringify({schema_version:1,entries})+'\n'),before);
  },signal);
}
module.exports={TTL,readCatalogCache,catalogBytes,atomicJson,publishCatalogCache,recordCatalogRejection};
