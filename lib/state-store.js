'use strict';
// Shared per-user state publication. Readers fail closed while a multi-file
// mutation is in flight; writers hold one lock across providers and targets.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {snapshot,stageFile,discard,sameFile,directory,unchanged}=require('./credential-registry.js');
const {PROVIDER,TARGET_BYTES,MODEL_BYTES,CONTEXT_BYTES,RECORD_BYTES,json,modelText,contextText,targetText,recordIdentity,recordLimits}=require('./state-schema.js');
const LOCK='.model-state.lock',MAX_STATE=256*1024,MAX_JOURNAL=4*1024*1024;
const missing=e=>e.code==='ENOENT';
function stateDirectory(env=process.env){
  const base=env.XDG_STATE_HOME||path.join(env.HOME||os.homedir(),'.local','state');
  if(!path.isAbsolute(base))throw new Error('XDG_STATE_HOME must be an absolute path');
  const dir=path.join(base,'crouter');directory(dir);return dir;
}
function pathsFor(dir,provider){
  if(!PROVIDER.test(provider))throw new Error('invalid model state provider');
  if(!path.isAbsolute(dir))throw new Error('XDG_STATE_HOME must be an absolute path');
  directory(dir);
  return {dir,provider,cache:path.join(dir,`models-${provider}.json`),model:path.join(dir,`last-model-${provider}`),context:path.join(dir,`${provider}-context`),record:path.join(dir,`selection-${provider}.json`),recent:path.join(dir,`recent-${provider}.json`)};
}
function statePaths(provider){return pathsFor(stateDirectory(),provider);}
function exists(file){try{fs.lstatSync(file);return true;}catch(e){if(missing(e))return false;throw e;}}
function assertReadable(dir,legacy){
  directory(dir);
  if(exists(path.join(dir,LOCK))||(legacy&&exists(path.join(dir,legacy))))throw new Error('model state is busy or interrupted; retry or run crouter state recover');
}
function revision(paths){
  const marks=[paths.model,paths.context,paths.record].map(file=>{try{const st=fs.lstatSync(file,{bigint:true});return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;}catch(e){if(missing(e))return '-';throw e;}});
  return crypto.createHash('sha256').update(marks.join('\n')).digest('hex');
}
function selectionSnapshot(paths,{locked=false}={}){
  const legacy=`.selection-${paths.provider}.lock`;
  if(!locked)assertReadable(paths.dir,legacy);
  const before=revision(paths),record=snapshot(paths.record,RECORD_BYTES).bytes;
  let model='',identity=null,context=null;
  if(record!==null){identity=recordIdentity(record,paths.provider);model=identity.model;}
  else{model=modelText(snapshot(paths.model,MODEL_BYTES).bytes);if(model)context=snapshot(paths.context,CONTEXT_BYTES).bytes;}
  if(!locked)assertReadable(paths.dir,legacy);
  if(revision(paths)!==before)throw new Error('saved model changed during read; retry');
  return {model,identity,context,revision:before};
}
function limitsOf(saved,model){
  if(saved.model!==model)return {};
  return saved.identity?recordLimits(saved.identity):{context:contextText(saved.context)};
}
function readTarget(dir){assertReadable(dir);const old=snapshot(path.join(dir,'selection'),TARGET_BYTES);assertReadable(dir);return targetText(old.bytes);}
function readStateJson(dir,name,max=MAX_STATE){assertReadable(dir);const old=snapshot(path.join(dir,name),max);assertReadable(dir);return old.bytes===null?null:json(old.bytes);}
function acquireStateLock(dir,{legacy=null,kind='node'}={}){
  if(!path.isAbsolute(dir))throw new Error('XDG_STATE_HOME must be an absolute path');directory(dir,true);
  const lock=path.join(dir,LOCK),owner={schema:1,pid:process.pid,token:crypto.randomUUID(),kind,legacy};
  try{fs.mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw new Error('model state is locked; retry or run crouter state recover');throw e;}
  const stat=fs.lstatSync(lock,{bigint:true});let legacyOwned=false;
  try{
    fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify(owner),{mode:0o600,flag:'wx'});
    if(legacy){const legacyPath=path.join(dir,legacy);fs.mkdirSync(legacyPath,{mode:0o700});legacyOwned=true;fs.writeFileSync(path.join(legacyPath,'owner'),owner.token,{mode:0o600,flag:'wx'});}
  }catch(e){if(legacyOwned)fs.rmSync(path.join(dir,legacy),{recursive:true,force:true});fs.rmSync(lock,{recursive:true,force:true});if(e.code==='EEXIST')throw new Error('model state is locked; retry after the other writer exits');throw e;}
  function release(preserve=false){
    if(preserve)return;
    if(!sameFile(stat,fs.lstatSync(lock,{bigint:true}))||json(snapshot(path.join(lock,'owner.json'),4096).bytes).token!==owner.token)throw new Error('model state lock changed; left untouched');
    if(legacyOwned){const legacyPath=path.join(dir,legacy);directory(legacyPath);if(snapshot(path.join(legacyPath,'owner'),128).bytes?.toString()!==owner.token)throw new Error('legacy model state lock changed; left untouched');fs.unlinkSync(path.join(legacyPath,'owner'));fs.rmdirSync(legacyPath);}
    fs.rmSync(lock,{recursive:true,force:true});
  }
  return {dir,lock,owner,release};
}
function withStateLock(dir,operation,options){
  const guard=acquireStateLock(dir,options);
  const failed=e=>{guard.release(e.preserveStateLock===true);throw e;};
  let result;
  try{result=operation(guard);}catch(e){return failed(e);}
  if(result&&typeof result.then==='function')return result.then(value=>{guard.release();return value;},failed);
  guard.release();return result;
}
function bytesEqual(a,b){return a===null||b===null?a===b:a.equals(b);}
function maxFor(name){return /^(?:last-model-|selection-|recent-)/.test(name)||name.endsWith('-context')||name==='selection'?RECORD_BYTES:MAX_STATE;}
function safeName(name){return typeof name==='string'&&name.length<=256&&(/^(?:last-model-|selection-|recent-)[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)||/^[A-Za-z0-9][A-Za-z0-9._-]*-context$/.test(name)||['selection','favorites.json','ui.json'].includes(name));}
function encode(bytes){return bytes===null?null:bytes.toString('base64');}
function decode(value){if(value===null)return null;if(typeof value!=='string'||!/^([A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))throw new Error('invalid state recovery data');return Buffer.from(value,'base64');}
function sameSnapshot(a,b){return a.bytes===null?b.bytes===null:sameFile(a.stat,b.stat)&&bytesEqual(a.bytes,b.bytes)&&a.mode===b.mode;}
function restore(change,guard){
  const current=snapshot(change.file,change.max);
  if(!bytesEqual(current.bytes,change.next)||(change.stage&&!sameFile(current.stat,change.stage.stat)))throw new Error('state changed after publication; left untouched');
  if(change.old.bytes===null){if(current.bytes!==null)fs.unlinkSync(change.file);}
  else{const staged=stageFile(path.join(guard.lock,change.name),change.old.bytes,change.old.mode);try{fs.renameSync(staged.temp,change.file);}finally{discard(staged.temp);}}
  const actual=snapshot(change.file,change.max);
  if(!bytesEqual(actual.bytes,change.old.bytes)||(actual.bytes!==null&&actual.mode!==change.old.mode))throw new Error('state rollback readback failed');
}
// Write every preimage into the private lock before publishing any target.
// All staged data is in the same filesystem. Track committed inodes, including
// rename-after-error, and never roll back files we did not actually modify.
function commitState(guard,updates){
  const changes=[],seen=new Set();let journal=false,uncertain=false;
  try{
    for(const [name,next] of updates){
      if(!safeName(name)||seen.has(name)||!(next===null||Buffer.isBuffer(next)))throw new Error('invalid state transaction');seen.add(name);
      const file=path.join(guard.dir,name),max=maxFor(name),old=snapshot(file,max);
      if(next!==null&&next.length>max)throw new Error('state data too large');
      if(old.bytes===null&&next===null)continue;
      const stage=next===null?null:stageFile(path.join(guard.lock,name),next);
      changes.push({name,file,max,old,next,stage,installed:false});
    }
    if(!changes.length)return;
    const bytes=Buffer.from(JSON.stringify({schema:1,token:guard.owner.token,changes:changes.map(c=>({name:c.name,old:encode(c.old.bytes),mode:c.old.mode,next:encode(c.next)}))}));
    if(bytes.length>MAX_JOURNAL)throw new Error('state recovery journal too large');
    const staged=stageFile(path.join(guard.lock,'journal.json'),bytes);fs.renameSync(staged.temp,path.join(guard.lock,'journal.json'));journal=true;
    for(const c of changes){
      if(!sameSnapshot(c.old,snapshot(c.file,c.max)))throw new Error('state changed before publication');
      try{if(c.next===null)fs.unlinkSync(c.file);else fs.renameSync(c.stage.temp,c.file);c.installed=true;}
      catch(e){try{const current=snapshot(c.file,c.max);if(c.next===null?current.bytes===null:sameFile(c.stage.stat,current.stat))c.installed=true;else if(!sameSnapshot(c.old,current))uncertain=true;}catch(_){uncertain=true;}throw e;}
      const current=snapshot(c.file,c.max);
      if(!bytesEqual(current.bytes,c.next)||(c.next!==null&&(current.mode!==0o600||!sameFile(c.stage.stat,current.stat))))throw new Error('state publication readback failed');
    }
  }catch(error){
    if(journal)for(const c of [...changes].reverse())if(c.installed)try{restore(c,guard);}catch(_){uncertain=true;}
    if(uncertain){const failure=new Error('state write failed; recovery required before further changes');failure.preserveStateLock=true;throw failure;}
    throw error;
  }
}
function recoverState(dir){
  directory(dir);const lock=path.join(dir,LOCK),st=fs.lstatSync(lock,{bigint:true});if(!st.isDirectory())throw new Error('invalid model state lock');
  const owner=json(snapshot(path.join(lock,'owner.json'),4096).bytes);
  if(owner.schema!==1||owner.kind!=='node'||!Number.isSafeInteger(owner.pid)||owner.pid<=1||typeof owner.token!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(owner.token))throw new Error('unverified or non-Node state writer; inspect its state manually');
  try{process.kill(owner.pid,0);throw new Error('model state writer is still active');}catch(e){if(e.code!=='ESRCH')throw e;}
  const claim=path.join(lock,'.recover-'+owner.token);fs.mkdirSync(claim,{mode:0o700});const claimStat=fs.lstatSync(claim,{bigint:true});let retired=false;
  try{
    if(!sameFile(st,fs.lstatSync(lock,{bigint:true}))||json(snapshot(path.join(lock,'owner.json'),4096).bytes).token!==owner.token)throw new Error('state lock ownership changed');
    if(owner.legacy){if(!/^\.(?:selection-[A-Za-z0-9][A-Za-z0-9._-]*|favorites)\.lock$/.test(owner.legacy))throw new Error('invalid legacy lock');const legacyPath=path.join(dir,owner.legacy);if(exists(legacyPath)&&(!directory(legacyPath)||snapshot(path.join(legacyPath,'owner'),128).bytes?.toString()!==owner.token))throw new Error('unverified legacy state lock; inspect manually');}
    const bytes=snapshot(path.join(lock,'journal.json'),MAX_JOURNAL).bytes;
    if(bytes!==null){
      const journal=json(bytes);if(journal.schema!==1||journal.token!==owner.token||!Array.isArray(journal.changes)||journal.changes.length>8)throw new Error('invalid state recovery journal');
      const seen=new Set(),changes=journal.changes.map(row=>{
        if(!safeName(row.name)||seen.has(row.name))throw new Error('invalid state recovery filename');seen.add(row.name);
        const max=maxFor(row.name),old=decode(row.old),next=decode(row.next),file=path.join(dir,row.name);
        if((old!==null&&(old.length>max||!Number.isInteger(row.mode)||row.mode<0||row.mode>0o777))||(next!==null&&next.length>max))throw new Error('invalid state recovery data');
        const current=snapshot(file,max),safeOff=Buffer.from(JSON.stringify({schema_version:1,paidFallback:false},null,2)+'\n');
        if(!bytesEqual(current.bytes,old)&&!bytesEqual(current.bytes,next)&&!(row.name==='ui.json'&&bytesEqual(current.bytes,safeOff)))throw new Error('state changed outside interrupted transaction; left untouched');
        // Recovery is not fresh consent to paid fallback. Even if the old
        // preference was affirmative, an interrupted preference change
        // always leaves paid routing disabled until expressly enabled again.
        const restore=row.name==='ui.json'&&old!==null?Buffer.from(JSON.stringify({schema_version:1,paidFallback:false},null,2)+'\n'):old;
        return {row:{...row,mode:row.name==='ui.json'&&restore!==null?0o600:row.mode},file,old:restore,next,current,max};
      });
      for(const c of changes.reverse()){
        if(!sameSnapshot(c.current,snapshot(c.file,c.max)))throw new Error('state changed during recovery');
        if(bytesEqual(c.current.bytes,c.old)&&(c.old===null||c.current.mode===c.row.mode))continue;
        if(c.old===null)fs.unlinkSync(c.file);
        else{const staged=stageFile(path.join(lock,c.row.name),c.old,c.row.mode);fs.renameSync(staged.temp,c.file);}
        const actual=snapshot(c.file,c.max);if(!bytesEqual(actual.bytes,c.old)||(c.old!==null&&actual.mode!==c.row.mode))throw new Error('state recovery readback failed');
      }
    }
    if(owner.legacy){if(!/^\.(?:selection-[A-Za-z0-9][A-Za-z0-9._-]*|favorites)\.lock$/.test(owner.legacy))throw new Error('invalid legacy lock');const legacyPath=path.join(dir,owner.legacy);if(exists(legacyPath)){directory(legacyPath);if(snapshot(path.join(legacyPath,'owner'),128).bytes?.toString()!==owner.token)throw new Error('unverified legacy state lock; inspect manually');fs.unlinkSync(path.join(legacyPath,'owner'));fs.rmdirSync(legacyPath);}}
    if(!sameFile(st,fs.lstatSync(lock,{bigint:true}))||json(snapshot(path.join(lock,'owner.json'),4096).bytes).token!==owner.token)throw new Error('state lock ownership changed before retirement');
    const retiredPath=lock+'.retired-'+crypto.randomUUID();fs.renameSync(lock,retiredPath);retired=true;fs.rmSync(retiredPath,{recursive:true,force:true});
  }finally{if(!retired)try{if(sameFile(claimStat,fs.lstatSync(claim,{bigint:true})))fs.rmdirSync(claim);}catch(_){} }
}
module.exports={stateDirectory,pathsFor,statePaths,assertReadable,revision,selectionSnapshot,limitsOf,readTarget,readStateJson,withStateLock,commitState,recoverState,LOCK};
