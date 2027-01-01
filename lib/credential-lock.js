'use strict';
// Cooperative per-checkout writer lock shared by normal key changes and
// migration. A crash may have interrupted a native Keychain write: NEVER
// reclaim such a lock automatically, even if its owner is no longer alive.
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {directory,stageFile,discard,sameFile,snapshot}=require('./credential-registry.js');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const WAIT_MS=30000;
async function withCredentialLock(root, operation) {
  const dir=path.join(root,'.state');directory(dir,true);
  const lock=path.join(dir,'.credential-write.lock');
  const bytes=Buffer.from(JSON.stringify({pid:process.pid,token:crypto.randomUUID()}));
  const staged=stageFile(lock,bytes);let acquired=false;
  try {
    const deadline=Date.now()+WAIT_MS;
    for(;;){
      try {fs.linkSync(staged.temp,lock);acquired=true;break;}
      catch(error){if(error.code!=='EEXIST')throw error;}
      // Do not treat a reused/unknown PID as permission to edit or release a
      // previous writer's state. Explain the recovery boundary instead.
      try {
        const stat=fs.lstatSync(lock);
        if(!stat.isFile()||stat.size>4096)throw new Error('invalid credential writer lock');
        const current=JSON.parse(fs.readFileSync(lock,'utf8'));
        if(!Number.isSafeInteger(current.pid)||current.pid<=1||typeof current.token!=='string')throw new Error('invalid credential writer lock');
        try{process.kill(current.pid,0);}catch(error){if(error.code==='ESRCH')throw new Error('interrupted credential writer; inspect private state before retrying');throw error;}
      }catch(error){if(error.code==='ENOENT')continue;throw error;}
      if(Date.now()>=deadline)throw new Error('credential writer is busy; retry after it finishes');
      await pause(50);
    }
    discard(staged.temp);
    return await operation();
  } catch(error) {
    // An unverified compensation is a recovery barrier, not permission for
    // another normal writer to overwrite possibly partial credential state.
    if(error.preserveCredentialLock===true)acquired=false;
    throw error;
  } finally {
    try {
      if(acquired){
        const current=snapshot(lock,4096);
        if(!sameFile(staged.stat,current.stat)||!current.bytes.equals(bytes))throw new Error('credential writer lock changed; left untouched');
        fs.unlinkSync(lock);
      }
    } finally {discard(staged.temp);}
  }
}
// A data-only migration capture/comparison must not race a cooperative
// credential writer. Do not create a private state directory just to verify
// an untouched checkout: if one appears during our read, invalidate it.
async function withCredentialRead(root,operation) {
  const dir=path.join(root,'.state');
  if(directory(dir))return withCredentialLock(root,operation);
  const result=await operation();
  if(directory(dir))throw new Error('credential metadata changed during migration; retry');
  return result;
}
module.exports={withCredentialLock,withCredentialRead};
