'use strict';
// One bounded TSV grammar for provider loading, key management and migration.
// No secret values are ever written to the keypool registry.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255}$/;
const REGISTRY_SURFACES = new Set(['plan', 'api', 'main', 'plus']);
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_REGISTRY = 16 * 1024 * 1024;
const sameFile = (a,b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const missing = error => error.code === 'ENOENT';

function parseRegistryTsv(text, errorMessage = 'invalid key registry') {
  const entries = [], seen = new Map();
  if (Buffer.byteLength(text) > MAX_REGISTRY) throw new Error(errorMessage);
  for (const line of String(text).split('\n').filter(Boolean)) {
    const pair = line.split('\t');
    if (pair.length !== 2 || !REGISTRY_SURFACES.has(pair[0]) || !SERVICE.test(pair[1])) throw new Error(errorMessage);
    const [surface, service] = pair;
    if (seen.has(service)) {
      if (seen.get(service) !== surface) throw new Error('key registry binds a service to multiple surfaces');
      continue; // tolerate duplicate legacy rows, but never duplicate a candidate
    }
    seen.set(service,surface); entries.push({surface,service});
  }
  return entries;
}
function serializeRegistry(rows) {
  return Buffer.from(rows.map(r => `${r.surface}\t${r.service}\n`).join(''));
}
function directory(dir, create = false) {
  try { if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid key storage directory'); }
  catch (error) {
    if (!missing(error)) throw error;
    if (!create) return false;
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid key storage directory');
  }
  return true;
}
// Open first, compare the descriptor against the non-following path snapshot,
// bound allocations even on concurrent growth, and reject links/special files.
function snapshot(file, max = MAX_REGISTRY) {
  let before;
  try {before=fs.lstatSync(file,{bigint:true});}
  catch(error){if(missing(error))return {bytes:null,stat:null,mode:null};throw error;}
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(max)) throw new Error('invalid key storage file');
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd,{bigint:true});
    if (!stat.isFile() || !sameFile(before,stat) || stat.nlink !== 1n || stat.size > BigInt(max)) throw new Error('changed key storage file');
    const buffer=Buffer.alloc(Number(stat.size));let got=0;
    while(got<buffer.length){const n=fs.readSync(fd,buffer,got,buffer.length-got,got);if(!n)break;got+=n;}
    // Verify size/identity after reading and never accept a concurrently
    // replaced, truncated or grown snapshot.
    const after = fs.fstatSync(fd,{bigint:true});
    if (got !== buffer.length || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs ||
        !sameFile(stat,fs.lstatSync(file,{bigint:true}))) throw new Error('changed key storage file');
    return {bytes:buffer,stat,mode:Number(stat.mode & 0o777n)};
  } finally {fs.closeSync(fd);}
}
function parsePortableCredentials(bytes){
  if(bytes===null)return Object.create(null);
  let data;
  try{data=JSON.parse(bytes);}catch(_){throw new Error('invalid portable credential store');}
  if(!data||typeof data!=='object'||Array.isArray(data)||Object.entries(data).some(([service,value])=>
    !SERVICE.test(service)||typeof value!=='string'||!value||value.length>65536||value.includes('\x00')))throw new Error('invalid portable credential store');
  return Object.assign(Object.create(null),data);
}
function sourceFingerprint(root,provider,providersDir=path.join(root,'providers')){
  if(!PROVIDER.test(provider))throw new Error('invalid provider declaration');
  const hash=crypto.createHash('sha256');
  const source=path.join(providersDir,provider+'.sh');
  for(const file of [source,path.join(root,'config.sh'),path.join(root,'.state','migration-env.sh')]){
    try{
      const stat=fs.statSync(file);
      if(!stat.isFile()||stat.size>16*1024*1024)throw new Error('invalid provider declaration');
      const bytes=fs.readFileSync(file);
      hash.update(String(bytes.length)+'\0');hash.update(bytes);
    }catch(error){if(!missing(error)||file===source)throw error;hash.update('-\0');}
  }
  return hash.digest('hex');
}
function readRegistry(file) {
  if (!directory(path.dirname(file))) return {bytes:null,stat:null,mode:null,rows:[]};
  const old=snapshot(file);
  return {...old,rows:old.bytes===null?[]:parseRegistryTsv(old.bytes.toString('utf8'))};
}
function unchanged(file, old, max) {
  const current=snapshot(file,max);
  return old.bytes===null ? current.bytes===null : sameFile(old.stat,current.stat) && current.bytes!==null && current.bytes.equals(old.bytes) && old.mode===current.mode;
}
function stageFile(file,bytes,mode=0o600) {
  directory(path.dirname(file),true);
  const temp=path.join(path.dirname(file),'.credential-'+crypto.randomUUID());
  const fd=fs.openSync(temp,'wx',mode);
  try {fs.writeFileSync(fd,bytes);fs.fchmodSync(fd,mode);fs.fsyncSync(fd);}
  catch(error){try{fs.unlinkSync(temp);}catch(_){}throw error;}
  finally {fs.closeSync(fd);}
  return {temp,stat:fs.lstatSync(temp,{bigint:true})};
}
function discard(temp){try{fs.unlinkSync(temp);}catch(error){if(!missing(error))throw error;}}
function replaceRegistry(file, rows) {
  const bytes=serializeRegistry(rows);parseRegistryTsv(bytes.toString('utf8'));
  const staged=stageFile(file,bytes);
  try{fs.renameSync(staged.temp,file);}finally{discard(staged.temp);}
}
if (require.main === module) {
  try {
    const [action,rawFile,surface,service]=process.argv.slice(2),file=path.resolve(rawFile);
    if(action==='fingerprint'){process.stdout.write(sourceFingerprint(file,surface,service));return;}
    const {rows}=readRegistry(file);
    if(action==='read')process.stdout.write(serializeRegistry(rows));
    else if(['add','remove'].includes(action)&&REGISTRY_SURFACES.has(surface)&&SERVICE.test(service)) {
      const matching=rows.find(r=>r.service===service);
      if(matching&&matching.surface!==surface)throw new Error('key registry binds a service to multiple surfaces');
      if(action==='add'&&!matching)replaceRegistry(file,[...rows,{surface,service}]);
      else if(action==='remove'&&matching)replaceRegistry(file,rows.filter(r=>r.service!==service));
    }else throw new Error('invalid key registry operation');
  } catch(_) {console.error('crouter: cannot read or update key registry; inspect private key metadata');process.exitCode=1;}
}
module.exports={SERVICE,PROVIDER,REGISTRY_SURFACES,MAX_REGISTRY,parseRegistryTsv,serializeRegistry,directory,snapshot,readRegistry,unchanged,stageFile,discard,sameFile,parsePortableCredentials,sourceFingerprint};
