'use strict';
// Bounded persistent local-model configuration. Model asset symlinks are
// separate from the registry file itself; only an explicit directory alias
// is canonicalized. A registration owns its stage and lock, never a later
// independent replacement of either pathname.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {snapshot,stageFile,sameFile}=require('./credential-registry.js');
const MAX=1024*1024;
const absent=error=>error.code==='ENOENT';
const invalid=message=>{throw Error('Invalid local model configuration: '+message);};

function canonicalFile(file){
  if(file===null)return null;
  let dir=path.dirname(file),tail=[];
  for(;;){
    try{
      const real=fs.realpathSync(dir);
      if(!fs.statSync(real).isDirectory())invalid('profile configuration directory is not a directory');
      return path.join(real,...tail,path.basename(file));
    }catch(error){
      if(!absent(error))throw error;
      // A dangling directory link is not a missing ordinary directory.
      try{fs.lstatSync(dir);invalid('profile configuration directory is unavailable');}
      catch(e){if(!absent(e))throw e;}
      const parent=path.dirname(dir);
      if(parent===dir)throw error;
      tail.unshift(path.basename(dir));dir=parent;
    }
  }
}
function parents(file,create=false){
  const dir=path.dirname(file);let current=path.parse(dir).root;
  for(const part of dir.slice(current.length).split(path.sep).filter(Boolean)){
    current=path.join(current,part);
    if(create){
      const mask=process.umask(0o077);
      try{fs.mkdirSync(current,{mode:0o700});}
      catch(error){if(error.code!=='EEXIST')throw error;}
      finally{process.umask(mask);}
    }
    try{if(!fs.lstatSync(current).isDirectory())invalid('linked/non-directory profile storage path');}
    catch(error){if(absent(error)&&!create)return;throw error;}
  }
}
function inspect(file,max=MAX){
  if(file===null)return {bytes:null,mode:null,stat:null};
  parents(file);
  try{return snapshot(file,max);}
  catch(error){
    if(/^invalid key storage file|changed key storage file/.test(error.message)||['ELOOP','ENOTDIR','EISDIR'].includes(error.code))
      invalid('profile file must be a stable regular JSON file below 1 MiB without links');
    throw error;
  }
}
function sameSnapshot(a,b){
  return a.bytes===null?b.bytes===null:
    b.bytes!==null&&sameFile(a.stat,b.stat)&&a.mode===b.mode&&a.stat.mtimeNs===b.stat.mtimeNs&&a.stat.ctimeNs===b.stat.ctimeNs&&a.bytes.equals(b.bytes);
}
function revision(file,item){
  const marks=item.stat?[item.stat.dev,item.stat.ino,item.stat.size,item.stat.mtimeNs,item.stat.ctimeNs,item.mode].map(String):null;
  return crypto.createHash('sha256').update(JSON.stringify([file,marks])).update(item.bytes||Buffer.alloc(0)).digest('hex');
}
function unlocked(file){
  if(file===null)return;
  try{fs.lstatSync(file+'.lock');throw Error('Local model configuration is locked by another writer; inspect interrupted state or retry');}
  catch(error){if(!absent(error))throw error;}
}
function readSnapshot(file){
  unlocked(file);
  const item=inspect(file);
  unlocked(file);
  return {...item,revision:revision(file,item)};
}
function discardOwned(staged){
  try{
    parents(staged.temp);
    if(sameFile(staged.stat,fs.lstatSync(staged.temp,{bigint:true})))fs.unlinkSync(staged.temp);
  }catch(error){if(!absent(error))throw error;}
}
function installed(current,stage,bytes,mode){
  return current.bytes!==null&&sameFile(current.stat,stage.stat)&&current.mode===mode&&current.bytes.equals(bytes);
}
function stage(file,bytes,mode=0o600){
  const value=stageFile(file,bytes,mode);
  try{
    if(!installed(inspect(value.temp),value,bytes,mode))throw Error('Local model configuration staging readback failed');
    return value;
  }catch(error){discardOwned(value);throw error;}
}
function acquire(file){
  parents(file,true);
  const lock=file+'.lock',bytes=Buffer.from(JSON.stringify({schema:1,pid:process.pid,token:crypto.randomUUID()}));
  const staged=stage(lock,bytes);
  let owned=false;
  try{
    try{fs.linkSync(staged.temp,lock);owned=true;}
    catch(error){
      // A reported failure may have installed the link. Remove only the
      // exact staged identity (never a competing lock).
      try{if(sameFile(staged.stat,fs.lstatSync(lock,{bigint:true})))fs.unlinkSync(lock);}
      catch(cleanup){if(!absent(cleanup))throw cleanup;}
      if(error.code==='EEXIST')throw Error('Local model configuration is locked by another writer; retry after it finishes');
      throw error;
    }
    discardOwned(staged);
    const before=inspect(lock,4096);
    if(!installed(before,staged,bytes,0o600))throw Error('Local model writer lock publication failed');
    const verify=()=>{if(!sameSnapshot(before,inspect(lock,4096)))throw Error('Local model writer lock ownership changed; left untouched');};
    return {verify,release(preserve=false){if(!preserve){verify();fs.unlinkSync(lock);}}};
  }catch(error){
    if(owned)try{if(sameFile(staged.stat,fs.lstatSync(lock,{bigint:true})))fs.unlinkSync(lock);}
      catch(cleanup){if(!absent(cleanup))throw cleanup;}
    throw error;
  }finally{discardOwned(staged);}
}
function restore(file,before,stageValue,data,guard){
  const verifyOwned=()=>{
    guard.verify();
    if(!installed(inspect(file),stageValue,data,0o600))throw Error('Local model configuration changed after publication; left untouched');
  };
  verifyOwned();
  if(before.bytes===null){
    let error;
    try{fs.unlinkSync(file);}catch(e){error=e;}
    if(inspect(file).bytes!==null)throw error||Error('Local model rollback readback failed');
  }else{
    const old=stage(file,before.bytes,before.mode);
    try{
      verifyOwned();
      let error;
      try{fs.renameSync(old.temp,file);}catch(e){error=e;}
      if(!installed(inspect(file),old,before.bytes,before.mode))throw error||Error('Local model rollback readback failed');
    }finally{discardOwned(old);}
  }
}
function updateProfile(file,prepare){
  const guard=acquire(file);
  let before,staged,data,published=false,uncertain=false;
  try{
    before=inspect(file);
    const change=prepare(before.bytes);
    data=change.data;
    if(!Buffer.isBuffer(data)||data.length>MAX)invalid('profile output exceeds 1 MiB');
    // Preserve the identity of an already-canonical private file.
    if(before.bytes!==null&&before.mode===0o600&&before.bytes.equals(data)){
      change.verify();guard.verify();
      if(!sameSnapshot(before,inspect(file)))throw Error('Local model configuration changed during registration; no profile was overwritten');
      return change.result;
    }
    staged=stage(file,data);
    change.verify();guard.verify();
    if(!sameSnapshot(before,inspect(file)))throw Error('Local model configuration changed during registration; no profile was overwritten');
    let error;
    try{fs.renameSync(staged.temp,file);}catch(e){error=e;}
    // A failed rename can have installed our inode, and a successful
    // syscall can fail its readback. Observe both cases before reporting.
    try{
      const current=inspect(file);
      published=installed(current,staged,data,0o600);
      if(!published&&!sameSnapshot(before,current))uncertain=true;
    }catch(e){uncertain=true;error=error||e;}
    if(error||!published)throw error||Error('Local model configuration publication readback failed');
    change.verify();guard.verify();
    if(!installed(inspect(file),staged,data,0o600)){
      uncertain=true;throw Error('Local model configuration changed after publication');
    }
    return change.result;
  }catch(error){
    if(published&&!uncertain)try{restore(file,before,staged,data,guard);}catch(_){uncertain=true;}
    if(uncertain)throw Error('Local model configuration publication or rollback could not be verified; recovery lock retained, inspect private configuration');
    throw error;
  }finally{
    try{if(staged)discardOwned(staged);}
    finally{guard.release(uncertain);}
  }
}
module.exports={MAX,canonicalFile,readSnapshot,updateProfile};
