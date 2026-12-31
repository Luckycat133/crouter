#!/usr/bin/env node
'use strict';
// The shell hands over resolved, non-secret declaration references. This
// transaction owns name allocation, native readback and the private metadata
// commit; a failed operation compensates before releasing the writer lock.
const fs=require('node:fs'), path=require('node:path'), cp=require('node:child_process');
const {withCredentialLock}=require('./credential-lock.js');
const {SERVICE,PROVIDER,MAX_REGISTRY,REGISTRY_SURFACES,parseRegistryTsv,serializeRegistry,directory,snapshot,readRegistry,unchanged,stageFile,discard,sameFile,parsePortableCredentials,sourceFingerprint}=require('./credential-registry.js');
const {MAX,assignments,expand,own}=require('./migration-archive.js');
const {createMigrationStore}=require('./migration-store.js');
const fail=message=>{throw new Error(message);};
const env=process.env;
const validSecret=value=>typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=65536&&!/[\s\x00-\x1f\x7f]/u.test(value);
const nativeLine=value=>typeof value==='string'&&Buffer.byteLength(value)<=65536&&!/[\x00\r\n]/.test(value);
const words=value=>String(value||'').trim().split(/\s+/).filter(Boolean);
function references(value){const refs=words(value);if(refs.some(ref=>!SERVICE.test(ref)))fail('invalid Keychain service declaration');return [...new Set(refs)];}
function readSecret(){
  const chunks=[];let length=0;
  for(;;){const b=Buffer.alloc(4096),n=fs.readSync(0,b,0,b.length,null);if(!n)break;length+=n;if(length>65538)fail('key input is too large');chunks.push(b.subarray(0,n));}
  const bytes=Buffer.concat(chunks),value=bytes.toString('utf8').replace(/\r?\n$/,'');
  if(!Buffer.from(bytes.toString('utf8')).equals(bytes)||!validSecret(value))fail('provide exactly one nonempty API key without whitespace or control characters');
  return value;
}
function nativeStatus(store,service){
  const result=store.runSecurity('find-generic-password',service);
  if(result.status===0)return true;
  if([44,45].includes(result.status)||result.error?.code==='ENOENT')return false;
  fail('Keychain access failed; unlock it and retry');
}
function nativePut(root,service,value){
  if(!nativeLine(value))fail('native Keychain value cannot be restored through its line prompt');
  const script='ROOT_DIR="$1" LIB_DIR="$1/lib"; . "$1/lib/keychain-io.sh"; IFS= read -r _managed_input; _keychain_put_native "$2" "$_managed_input"';
  const result=cp.spawnSync('sh',['-c',script,'credential',root,service],{input:value+'\n',env:{...env,ROOT_DIR:root,LIB_DIR:path.join(root,'lib')},stdio:['pipe','ignore','ignore'],timeout:45000});
  if(result.status!==0)fail('Keychain write failed');
}
function readNative(store,service){
  const present=nativeStatus(store,service),value=store.readKey(service,true);
  if(present!==(value!==null))fail('Keychain metadata and secret readback disagree');
  return value;
}
function nativeDelete(store,service){
  store.deleteKey(service);
  if(readNative(store,service)!==null)fail('Keychain delete readback failed');
}
function declarations(mode){
  const rows=[];
  const add=(surface,value)=>{for(const service of references(value))rows.push({surface,service});};
  if(mode==='surfaces'){add('plan',env.CR_DECLARED_PLAN);add('api',env.CR_DECLARED_API);}
  else if(mode==='keypool'){add('plus',env.CR_DECLARED_PLUS);add('main',env.CR_DECLARED_MAIN);}
  else add('single',env.CR_DECLARED_SINGLE);
  return rows;
}
function mergeBindings(declared,rows){
  const seen=new Map();
  for(const row of [...declared,...rows]){
    if(seen.has(row.service)&&seen.get(row.service)!==row.surface)fail('Keychain service is already bound to another surface');
    seen.set(row.service,row.surface);
  }
  return seen;
}
// Reserve other providers' registry rows and statically resolvable declared
// services, including disabled providers. Never source their shell scripts
// or invoke their hooks. An unknown existing Keychain item is also never
// claimed by a new registration. The target's declarations were evaluated
// normally by the dispatcher, not guessed from shell source.
function foreignReferences(root,registryDir,provider,providersDir){
  const refs=new Set();
  if(directory(registryDir))for(const filename of fs.readdirSync(registryDir)){
    if(!filename.endsWith('.tsv')||filename===provider+'.tsv')continue;
    if(!PROVIDER.test(filename.slice(0,-4)))fail('invalid key registry filename');
    for(const row of readRegistry(path.join(registryDir,filename)).rows)refs.add(row.service);
  }
  const inherited={...env};
  try{for(const [name,value] of Object.entries(assignments(fs.readFileSync(path.join(root,'config.sh'),'utf8')))){const resolved=expand(value,inherited);if(resolved!==null)inherited[name]=resolved;}}catch(error){if(error.code!=='ENOENT')throw error;}
  for(const filename of fs.readdirSync(providersDir)){
    if(!filename.endsWith('.sh')||filename===provider+'.sh')continue;
    const file=path.join(providersDir,filename),st=fs.statSync(file);
    if(!st.isFile()||st.size>MAX)fail('invalid provider declaration');
    const vars=assignments(fs.readFileSync(file,'utf8'));
    const values={...inherited};
    for(const [name,value] of Object.entries(vars)){const resolved=expand(value,values);if(resolved!==null)values[name]=resolved;}
    const get=name=>expand(vars[name],values)||'';
    const mode=get('AUTH_MODE');
    const fields=mode==='surfaces'?['PLAN_KEYS','API_KEYS']:mode==='keypool'?['AUTH_KEYS','PLUS_KEYS']:[];
    if(mode==='keychain')fields.push('AUTH_REFERENCE');
    if(mode==='env')fields.push('AUTH_KEYCHAIN_FALLBACK');
    fields.push('API_KEY_REF');
    for(const field of fields)for(const ref of words(get(field)))if(SERVICE.test(ref))refs.add(ref);
  }
  return refs;
}
function checkFile(file,old,max){if(!unchanged(file,old,max))fail('credential metadata changed during operation');}
function fileChange(file,old,bytes,max){
  if(bytes.length>max)fail('credential metadata exceeds size limit');
  const stage=stageFile(file,bytes);
  return {file,old,bytes,max,stage,installed:false,uncertain:false};
}
function commit(change){
  const {file,old,max,stage,bytes}=change;checkFile(file,old,max);
  try{fs.renameSync(stage.temp,file);change.installed=true;}
  catch(error){
    // A filesystem may report a failure after completing the rename. The
    // staged inode, not just equal content, proves that we installed it.
    try{const current=snapshot(file,max);if(sameFile(stage.stat,current.stat))change.installed=true;else if(!unchanged(file,old,max))change.uncertain=true;}
    catch(_){change.uncertain=true;}
    throw error;
  }
  const current=snapshot(file,max);
  if(!sameFile(stage.stat,current.stat)||!current.bytes.equals(bytes)||current.mode!==0o600)fail('credential metadata readback failed');
}
function restoreFile(change){
  if(change.uncertain)fail('uncertain credential metadata replacement');
  if(!change.installed)return;
  const {file,old,bytes,max,stage}=change,current=snapshot(file,max);
  if(!sameFile(stage.stat,current.stat)||!current.bytes.equals(bytes))fail('credential metadata changed after installation; left untouched');
  if(old.bytes===null)fs.unlinkSync(file);
  else{const staged=stageFile(file,old.bytes,old.mode);try{fs.renameSync(staged.temp,file);}finally{discard(staged.temp);}}
  const restored=snapshot(file,max);
  if(old.bytes===null?restored.bytes!==null:(!restored.bytes||!restored.bytes.equals(old.bytes)||restored.mode!==old.mode))fail('credential metadata rollback readback failed');
}
function restoreNative(root,store,service,old){
  const current=readNative(store,service);if(current===old)return;
  if(old===null)nativeDelete(store,service);
  else{nativePut(root,service,old);if(readNative(store,service)!==old)fail('Keychain rollback readback failed');}
}
async function mutate(root,state,provider,surface,action,requested,secret){
  const providersDir=path.resolve(env.CR_KEY_PROVIDERS_DIR||path.join(root,'providers'));
  if(!env.CR_KEY_SOURCE_REVISION||sourceFingerprint(root,provider,providersDir)!==env.CR_KEY_SOURCE_REVISION)fail('credential configuration changed; retry the operation');
  const mode=env.CR_KEY_MODE,declared=declarations(mode);
  const allowed=mode==='surfaces'?['plan','api']:mode==='keypool'?['main','plus']:['single'];
  if(!allowed.includes(surface))fail('invalid credential surface');
  const registryDir=path.join(state,'keypools'),file=path.join(registryDir,provider+'.tsv');
  const oldRegistry=readRegistry(file);
  if(oldRegistry.rows.some(row=>!allowed.includes(row.surface)))fail('key registry contains a surface not declared by this provider');
  const bindings=mergeBindings(declared,oldRegistry.rows),foreign=foreignReferences(root,registryDir,provider,providersDir);
  const store=createMigrationStore({root,max:MAX,servicePattern:SERVICE,fail,own});
  const portableFile=store.safe(store.stateFiles().credentials),oldPortable=snapshot(portableFile,MAX),portable=parsePortableCredentials(oldPortable.bytes);
  const known=service=>Object.hasOwn(portable,service)||nativeStatus(store,service);
  let service=requested;
  if(!service){
    if(action!=='add')fail('remove requires a service name');
    service=declared.find(row=>row.surface===surface&&!known(row.service))?.service;
    if(!service){
      if(surface==='single')fail('provider has no Keychain target');
      let n=2;
      do{service=`${provider}-${surface}-${n++}`;if(!SERVICE.test(service)||n>10002)fail('cannot allocate a Keychain service name');}
      while(bindings.has(service)||foreign.has(service)||known(service));
    }
  }
  if(!SERVICE.test(service))fail('invalid Keychain service name');
  const bound=bindings.get(service);
  if(bound&&bound!==surface||foreign.has(service))fail('Keychain service is already bound to another provider or surface');
  if(action==='remove'&&bound!==surface)fail('remove: service is not in the selected surface');
  if(surface==='single'&&bound!=='single')fail('provider has no Keychain target');
  if(action==='add'&&!bound&&known(service))fail('Keychain service already exists outside this credential binding');
  // Validate all destinations and stage the complete metadata before touching
  // the native credential. Only an explicitly bound slot may be rotated.
  if(action==='add'&&!store.hasSecurity())fail('macOS Keychain storage requires security and expect');
  const oldNative=readNative(store,service);
  if(oldNative!==null&&!nativeLine(oldNative))fail('existing Keychain value cannot be safely restored; manage it directly');
  const changes=[];
  let attempted=false;
  try{
    let nextRows=oldRegistry.rows;
    if(action==='add'&&!bound)nextRows=[...nextRows,{surface,service}];
    if(action==='remove')nextRows=nextRows.filter(row=>row.service!==service);
    if(nextRows!==oldRegistry.rows&&(nextRows.length!==oldRegistry.rows.length||action==='add')){
      const bytes=serializeRegistry(nextRows);parseRegistryTsv(bytes.toString('utf8'));
      changes.push(fileChange(file,oldRegistry,bytes,MAX_REGISTRY));
    }
    if(Object.hasOwn(portable,service)){
      delete portable[service];changes.push(fileChange(portableFile,oldPortable,Buffer.from(JSON.stringify(portable)),MAX));
    }
    checkFile(file,oldRegistry,MAX_REGISTRY);checkFile(portableFile,oldPortable,MAX);
    if(action==='add'){
      attempted=true;nativePut(root,service,secret);
      if(readNative(store,service)!==secret)fail('Keychain write readback failed');
    }else if(oldNative!==null){attempted=true;nativeDelete(store,service);}
    if(sourceFingerprint(root,provider,providersDir)!==env.CR_KEY_SOURCE_REVISION)fail('credential configuration changed during operation');
    if(!changes.some(change=>change.file===file))checkFile(file,oldRegistry,MAX_REGISTRY);
    if(!changes.some(change=>change.file===portableFile))checkFile(portableFile,oldPortable,MAX);
    for(const change of changes)commit(change);
    if(surface==='single')console.log(action==='add'?`stored key for '${provider}' in Keychain service '${service}'`:`removed Keychain item '${service}' for provider '${provider}'`);
    else console.log(`${action==='add'?'added':'removed'} '${service}' ${action==='add'?'to':'from'} ${surface} surface of provider '${provider}'`);
    if(action==='add')console.log(`verify: crouter list ${provider}`);
  }catch(error){
    let uncertain=false;
    for(const change of [...changes].reverse())try{restoreFile(change);}catch(_){uncertain=true;}
    if(attempted)try{restoreNative(root,store,service,oldNative);}catch(_){uncertain=true;}
    if(uncertain){const recovery=new Error('credential change failed; rollback could not be verified, inspect Keychain and private registry');recovery.preserveCredentialLock=true;throw recovery;}
    fail('credential change failed; original credential and registry preserved');
  }finally{for(const change of changes)discard(change.stage.temp);}
}
async function main(){
  const [rawRoot,rawState,provider,surface,action,requested='']=process.argv.slice(2);
  if(!rawRoot||!rawState||!PROVIDER.test(provider)||!['add','remove'].includes(action))fail('invalid credential operation');
  const root=fs.realpathSync(rawRoot),state=path.resolve(rawState);
  const secret=action==='add'?readSecret():null;
  await withCredentialLock(root,()=>mutate(root,state,provider,surface,action,requested,secret));
}
main().catch(error=>{
  // Only known redacted errors are printed. Native stderr and raw JSON/keys
  // never enter user-visible diagnostic text.
  const safe=/^(?:invalid (?:credential|Keychain|key registry|provider|portable|key storage)|Keychain |macOS Keychain|credential (?:change|writer|metadata|configuration)|interrupted credential|provide exactly|key input|remove:|provider has|cannot (?:allocate|verify)|existing Keychain|key registry)/;
  console.error('crouter: '+(safe.test(error.message)?error.message:'credential operation failed; inspect private registry and Keychain access'));
  process.exitCode=1;
});
