'use strict';
// One migration transaction owns only its verified file publications and
// observed native credential mutations. A failed syscall is not evidence
// that it made no change. Never compensate an unrelated later edit.
const fs=require('node:fs');
const {sameFile}=require('./credential-registry.js');

function equalBytes(a,b){return a===null||b===null?a===b:a.equals(b);}
function sameSnapshot(a,b){
    return equalBytes(a.bytes,b.bytes)&&(a.bytes===null||
        sameFile(a.stat,b.stat)&&a.mode===b.mode&&a.stat.mtimeNs===b.stat.mtimeNs&&a.stat.ctimeNs===b.stat.ctimeNs);
}
function fail(message){throw new Error(message);}
function matchesStage(current,stage,bytes,mode){
    return current.bytes!==null&&sameFile(current.stat,stage.stat)&&current.mode===mode&&current.bytes.equals(bytes);
}
function nativeEqual(a,b){return a.value===b.value&&a.present===b.present;}
function nativeConsistent(item){return item.present===(item.value!==null);}
function nativeSnapshot(store,service,strict=true){
    const value=store.readKey(service,true),present=store.nativeKeyStatus(service);
    const current={value,present};
    if(strict&&!nativeConsistent(current))fail('Keychain metadata and secret readback disagree');
    return current;
}

// Cache the exact read preimages (including missing files) so collection,
// planning and verification consume one view. Recheck after any external
// writer/prompt and again before reporting a successful comparison.
function snapshotScope(store,max){
    const files=new Map(),directories=new Map();
    let total=0;
    function file(name){
        if(!files.has(name)){
            const value=store.inspect(name);
            total+=value.bytes?.length||0;
            if(total>max)fail('migration snapshot exceeds its size limit');
            files.set(name,value);
        }
        return files.get(name);
    }
    function names(dir,filter=()=>true,{allowCreation=false}={}){
        if(!directories.has(dir)){
            const capture=()=>store.directorySnapshot(dir,filter);
            directories.set(dir,{before:capture(),capture,allowCreation});
        }
        return directories.get(dir).before.names;
    }
    function verify(exclude=new Set()){
        for(const [name,before] of files)if(!exclude.has(name)&&!sameSnapshot(before,store.inspect(name)))fail('migration files changed during operation; retry');
        for(const {before,capture,allowCreation} of directories.values()){
            const current=capture();
            if((before.stat===null&&!allowCreation&&current.stat!==null)||
                before.stat!==null&&!sameFile(before.stat,current.stat)||
                JSON.stringify(before.names)!==JSON.stringify(current.names))fail('migration file inventory changed during operation; retry');
        }
    }
    return {file,names,verify};
}
function fileChanges(writes,scope,max,archiveFile){
    const changes=[],seen=new Set();
    let size=0;
    for(const w of writes){
        if(seen.has(w.file))fail('duplicate migration destination');
        if(w.file===archiveFile)fail('migration input package is also a destination file');
        seen.add(w.file);
        if(w.data!==null&&(!Buffer.isBuffer(w.data)||w.data.length>max))fail('migration destination content is too large');
        const old=scope.file(w.file);
        if(w.data===null&&old.bytes===null)continue;
        // Reserve the complete bounded preimage before any native write.
        size+=old.bytes===null?0:Math.ceil(old.bytes.length/3)*4;
        if(size>max)fail('migration rollback backup exceeds its size limit');
        changes.push({...w,old,stage:null,installed:false,uncertain:false});
    }
    return changes;
}
function nativeChanges(store,keys,max,files){
    let size=files.reduce((total,c)=>total+Buffer.byteLength(c.file)+64+(c.old.bytes===null?0:Math.ceil(c.old.bytes.length/3)*4),0);
    return keys.map(key=>{
        const old=nativeSnapshot(store,key.service);
        if(old.value!==null&&(/[\r\n\x00]/.test(old.value)||old.value.length>65536))fail('Keychain value cannot be safely restored through its native line prompt');
        size+=Buffer.byteLength(JSON.stringify({service:key.service,value:old.value}));
        if(size>max)fail('migration rollback backup exceeds its size limit');
        return {...key,old,attempted:false,observed:null};
    });
}
function checkNative(store,changes){
    for(const c of changes)if(!nativeEqual(c.old,nativeSnapshot(store,c.service)))fail('Keychain value changed before migration publication');
}
function stageFiles(store,changes){
    for(const c of changes){
        // Preserve untouched files and their identity on idempotent import,
        // except an unsafe mode must still be corrected.
        if(c.data!==null&&(!equalBytes(c.old.bytes,c.data)||c.old.mode!==0o600))c.stage=store.stage(c.file,c.data,0o600);
    }
}
function verifyFile(store,c){
    const current=store.inspect(c.file);
    if(c.installed){
        if(c.data===null?current.bytes!==null:!matchesStage(current,c.stage,c.data,0o600))fail('migration file publication readback failed');
    }else if(!sameSnapshot(c.old,current))fail('migration destination changed during publication');
}
function commitFile(store,c){
    if(!sameSnapshot(c.old,store.inspect(c.file)))fail('migration destination changed before publication');
    if(c.data!==null&&!c.stage)return;
    // Inspect after BOTH success and failure: rename/unlink may report an
    // error after changing the directory entry (or success without it).
    let error;
    try{if(c.data===null)fs.unlinkSync(c.file);else fs.renameSync(c.stage.temp,c.file);}
    catch(e){error=e;}
    try{
        const current=store.inspect(c.file);
        const owned=c.data===null?current.bytes===null:matchesStage(current,c.stage,c.data,0o600);
        if(owned)c.installed=true;
        else if(!sameSnapshot(c.old,current))c.uncertain=true;
        if(!owned&&!error)error=new Error('migration file publication readback failed');
    }catch(e){c.uncertain=true;error=error||e;}
    if(error)throw error;
}
function commitNative(store,c){
    if(!nativeEqual(c.old,nativeSnapshot(store,c.service)))fail('Keychain value changed before migration publication');
    if(c.old.value===c.value)return;
    c.attempted=true;
    let error;
    try{store.writeKey(c.service,c.value);}catch(e){error=e;}
    // Even on a failed writer observe the actual resulting value. This is
    // the only value we may compensate later; do not overwrite a subsequent
    // independent edit just because the service was once touched by import.
    try{c.observed=nativeSnapshot(store,c.service,false);}
    catch(e){error=error||e;}
    if(error)throw error;
    if(!nativeConsistent(c.observed)||c.observed.value!==c.value)fail('Keychain write readback failed');
}
function restoreFile(store,c){
    if(c.uncertain)fail('migration file publication is uncertain');
    if(!c.installed)return;
    verifyFile(store,c);
    if(c.old.bytes===null){
        let error;
        try{fs.unlinkSync(c.file);}catch(e){error=e;}
        if(store.inspect(c.file).bytes!==null)throw error||new Error('migration file rollback readback failed');
    }else{
        const stage=store.stage(c.file,c.old.bytes,c.old.mode);
        try{
            // Recheck after staging the preimage, before replacing the
            // currently owned result. A matching byte string alone is not
            // proof the migrated file still belongs to this transaction.
            verifyFile(store,c);
            let error;
            try{fs.renameSync(stage.temp,c.file);}catch(e){error=e;}
            const actual=store.inspect(c.file);
            if(!matchesStage(actual,stage,c.old.bytes,c.old.mode))throw error||new Error('migration file rollback readback failed');
        }finally{store.discardStage(stage);}
    }
    const actual=store.inspect(c.file);
    if(!equalBytes(actual.bytes,c.old.bytes)||actual.bytes!==null&&actual.mode!==c.old.mode)fail('migration file rollback readback failed');
}
function restoreNative(store,c){
    if(!c.attempted)return;
    const current=nativeSnapshot(store,c.service,false);
    if(nativeEqual(current,c.old))return;
    if(!c.observed||current.value!==c.observed.value)fail('Keychain value changed after migration write; left untouched');
    let error;
    try{
        if(c.old.value===null)store.deleteKey(c.service);
        else store.writeKey(c.service,c.old.value);
    }catch(e){error=e;}
    if(!nativeEqual(nativeSnapshot(store,c.service),c.old))throw error||new Error('Keychain rollback readback failed');
}
function backupPayload(files,keys){
    return {format:'crouter-rollback-1',files:files.map(c=>({file:c.file,mode:c.old.mode,data:c.old.bytes===null?null:c.old.bytes.toString('base64')})),keys:keys.map(c=>({service:c.service,value:c.old.value}))};
}
// The caller owns the cooperative credential/state locks and has already
// validated the authenticated package. All stages/backup must exist before
// touching any native item. The result is not committed until every file,
// native value and untouched dependency reads back as expected.
function applyMigration(store,files,keys,scope,backup,writeBackup){
    let backupSnapshot=null;
    const checkBackup=()=>{
        if(!backupSnapshot||!sameSnapshot(backupSnapshot,store.inspect(backup)))fail('migration rollback backup changed; no further publication');
    };
    try{
        scope.verify();
        backupSnapshot=writeBackup(backupPayload(files,keys));
        scope.verify();
        stageFiles(store,files);
        scope.verify();checkNative(store,keys);checkBackup();
        for(const c of keys)commitNative(store,c);
        scope.verify();checkBackup();
        for(const c of files)commitFile(store,c);
        for(const c of files)verifyFile(store,c);
        for(const c of keys)if(nativeSnapshot(store,c.service).value!==c.value)fail('Keychain final migration readback failed');
        // Native verification is an external boundary; recheck files again
        // after it in case an independent process edited a published file.
        for(const c of files)verifyFile(store,c);
        scope.verify(new Set(files.filter(c=>c.installed).map(c=>c.file)));
        checkBackup();
        for(const c of files)if(c.stage)store.discardStage(c.stage);
    }catch(error){
        const errors=[];
        for(const c of [...files].reverse())try{restoreFile(store,c);}catch(_){errors.push('file');}
        for(const c of [...keys].reverse())try{restoreNative(store,c);}catch(_){errors.push('Keychain');}
        for(const c of files)if(c.stage)try{store.discardStage(c.stage);}catch(_){errors.push('file');}
        if(!backupSnapshot&&!errors.length)throw error;
        let backupVerified=true;
        try{checkBackup();}catch(_){backupVerified=false;}
        const failure=new Error('import failed; '+(errors.length?'rollback needs attention: '+[...new Set(errors)].join(', '):'changes made by import rolled back')+(backupVerified?'. Encrypted backup: ':'. Encrypted backup missing or changed: ')+backup);
        if(errors.length){failure.preserveCredentialLock=true;failure.preserveStateLock=true;}
        throw failure;
    }
}
function replacePrivateFile(store,file,update,max){
    const scope=snapshotScope(store,max);
    const changes=fileChanges([{file,data:update(scope.file(file).bytes)}],scope,max);
    try{
        stageFiles(store,changes);
        for(const c of changes){commitFile(store,c);verifyFile(store,c);if(c.stage)store.discardStage(c.stage);}
    }catch(error){
        let uncertain=false;
        for(const c of changes)try{restoreFile(store,c);}catch(_){uncertain=true;}
        for(const c of changes)if(c.stage)try{store.discardStage(c.stage);}catch(_){uncertain=true;}
        if(uncertain){const failure=new Error('migration credential metadata rollback needs attention');failure.preserveCredentialLock=true;throw failure;}
        throw error;
    }
}
module.exports={sameSnapshot,snapshotScope,nativeSnapshot,fileChanges,nativeChanges,applyMigration,replacePrivateFile};
