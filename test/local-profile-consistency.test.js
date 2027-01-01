'use strict';
// Actual dispatcher and private local-file fixtures. No model runtime, Keychain,
// provider service, download, or real credentials can be invoked.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const {test,after}=require('node:test');
const project=path.resolve(__dirname,'..'),temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-profile-consistency-')));
const shell=process.env.TEST_SHELL||'sh',exists=f=>fs.existsSync(f),read=f=>fs.readFileSync(f,'utf8'),mode=f=>fs.statSync(f).mode&0o777;
function put(file,value,permissions=0o600){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,value);fs.chmodSync(file,permissions);}
const encode=models=>JSON.stringify({schema:1,models},null,2)+'\n';
let sequence=0;
const faultCode=`
const fs=require('node:fs'),path=require('node:path');
const repo=process.env.TEST_PROFILE_REPO,file=process.env.TEST_PROFILE_FILE,fault=process.env.TEST_PROFILE_FAULT;
if(repo&&repo.includes('crouter-profile-consistency-')&&file&&file.includes('crouter-profile-consistency-')){
 const profile=path.join(repo,'lib','local-model-profiles.js'),route=path.join(repo,'lib','route-build.js');
 const original=fs.readFileSync,rename=fs.renameSync,open=fs.openSync,sync=fs.fsyncSync,write=fs.writeFileSync,link=fs.linkSync,read=fs.readSync;
 const opened=new Map();let used=false;const boom=()=>Object.assign(new Error('fixture publication error'),{code:'EIO'});
 function mutateProfile(mode){
   const doc=JSON.parse(original(file,'utf8'));
   if(mode==='remove-profile')doc.models=[];
   else if(mode==='replace-profile')doc.models[0].contextTokens=8192;
   else if(mode==='grow-profile')doc.models.push({provider:'mlx-vlm',id:'later-model',source:process.env.TEST_PROFILE_SOURCE});
   write(file,JSON.stringify(doc));
 }
 if(process.argv[1]===profile){
   if((fault==='replace-profile'||fault==='remove-profile')&&['catalog','snapshot'].includes(process.argv[2]))process.on('exit',()=>{if(process.exitCode!==1)mutateProfile(fault);});
   if(fault==='replace-during-read'){
     fs.readFileSync=function(name){const bytes=original.apply(this,arguments);if(!used&&name===file){used=true;mutateProfile('grow-profile');}return bytes;};
     fs.readSync=function(fd){const bytes=read.apply(this,arguments);if(!used&&opened.get(fd)===file){used=true;mutateProfile('grow-profile');}return bytes;};
   }
   fs.openSync=function(name){const fd=open.apply(this,arguments);opened.set(fd,name);return fd;};
   fs.fsyncSync=function(fd){const result=sync.apply(this,arguments),name=opened.get(fd);
      if(!used&&typeof name==='string'&&fs.realpathSync(path.dirname(name))===fs.realpathSync(path.dirname(file))&&name!==file&&name!==file+'.lock'&&fs.existsSync(file)){
        const staged=original(name,'utf8');
        if(staged.includes('"schema"')&&staged.includes('"models"')){
          if(fault==='same-bytes-preimage'){used=true;const temp=file+'.external';write(temp,original(file));rename(temp,file);}
          if(fault==='lock-replacement'){used=true;const temp=file+'.external-lock';write(temp,original(file+'.lock'));rename(temp,file+'.lock');}
          if(fault==='source-removed'){used=true;fs.unlinkSync(process.env.TEST_PROFILE_SOURCE);}
          if(fault==='alias-redirection'){used=true;fs.unlinkSync(process.env.TEST_PROFILE_ALIAS);fs.symlinkSync(process.env.TEST_PROFILE_OTHER,process.env.TEST_PROFILE_ALIAS);}
        }
      }
      return result;
   };
   fs.renameSync=function(src,dest){
     if(!used&&dest===file&&fault==='noop-rename'){used=true;return;}
     if(!used&&dest===file&&fault==='after-rename-error'){used=true;rename.apply(this,arguments);throw boom();}
     if(!used&&dest===file&&fault==='source-removed-after'){used=true;const result=rename.apply(this,arguments);fs.unlinkSync(process.env.TEST_PROFILE_SOURCE);return result;}
     if(!used&&dest===file&&fault==='foreign-publication'){used=true;rename.apply(this,arguments);const tmp=file+'.external';write(tmp,JSON.stringify({schema:1,models:[{provider:'mlx-vlm',id:'foreign-update',source:process.env.TEST_PROFILE_SOURCE}]}));rename(tmp,file);return;}
     return rename.apply(this,arguments);
   };
   if(fault==='restrictive-umask')process.umask(0o277);
 }
 if(process.argv[1]===path.join(repo,'bin','crouter-models')&&fault==='replace-before-apply'){
   const children=require('node:child_process');
   // The catalog's cancellable child now uses spawn. Preserve the same
   // deterministic interleaving at actual dispatch (also test old sync path).
   for(const name of ['spawn','spawnSync']){
     const spawn=children[name];
     children[name]=function(cmd,args){
       if(!used&&cmd===path.join(repo,'bin','crouter')&&Array.isArray(args)&&args.includes('--apply-only')){used=true;mutateProfile('replace-profile');}
       return spawn.apply(this,arguments);
     };
   }
 }
 if(process.argv[1]===route){
   if(process.argv[2]==='combine'){
     fs.writeFileSync=function(name){const result=write.apply(this,arguments);if(name===process.argv[4])write(process.env.TEST_PROFILE_ROUTES,original(name));return result;};
   }
   if(fault==='mixed-unified'&&process.argv[2]==='candidates'&&process.env.CR_PREFIX==='bonsai')process.on('exit',()=>mutateProfile('grow-profile'));
 }
}
`;
new Function(faultCode); // reject a malformed fault fixture before any negative assertion.
function fixture(label){
  const base=path.join(temporary,String(++sequence)+'-'+label),repo=path.join(base,'repo'),home=path.join(base,'home'),tools=path.join(base,'tools'),tmp=path.join(base,'tmp'),source=path.join(base,'model'),gguf=path.join(base,'model.gguf'),file=path.join(base,'profiles','local-models.json');
  for(const dir of [repo,home,tools,tmp,source,path.dirname(file),path.join(repo,'providers')])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  for(const name of ['bin','lib'])fs.cpSync(path.join(project,name),path.join(repo,name),{recursive:true});
  for(const name of ['mlx-vlm','llama-cpp','splash','bonsai','ollama','songe'])fs.copyFileSync(path.join(project,'providers',name+'.sh'),path.join(repo,'providers',name+'.sh'));
  put(path.join(repo,'VERSION'),'fixture\n');put(path.join(source,'config.json'),'{}');put(gguf,'synthetic GGUF');
  const marker=path.join(base,'forbidden'),routes=path.join(base,'routes.json'),preload=path.join(base,'fault.cjs');
  for(const name of ['security','claude','curl','ollama','splash','llama-server','python','python3']){
    put(path.join(tools,name),'#!/bin/sh\nprintf forbidden >> "$TEST_FORBIDDEN"\nexit 95\n',0o700);
  }
  put(preload,faultCode);
  const env={PATH:tools+path.delimiter+path.dirname(process.execPath)+path.delimiter+'/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,USER:'fixture',NODE_BIN:process.execPath,CLAUDE_BIN:path.join(tools,'claude'),XDG_STATE_HOME:path.join(home,'state'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),TMPDIR:tmp,CROUTER_LOCAL_MODELS_FILE:file,CROUTER_DISABLED_PROVIDERS:'ollama songe',TEST_PROFILE_REPO:repo,TEST_PROFILE_FILE:file,TEST_PROFILE_SOURCE:source,TEST_PROFILE_ROUTES:routes,TEST_FORBIDDEN:marker,NODE_OPTIONS:'--require='+preload};
  const entry=path.join(repo,'bin/crouter');
  function run(args,extra={}){
    const result=cp.spawnSync(shell,[entry,...args],{env:{...env,...extra},cwd:base,encoding:'utf8',timeout:30000});
    if(result.error)throw result.error;
    assert.equal(exists(marker),false,'metadata/registration started a forbidden external process');
    return result;
  }
  const profile=(id='fixture-model',more={})=>({provider:'mlx-vlm',id,source,...more});
  const save=(models=[profile()],permissions=0o600)=>put(file,encode(models),permissions);
  const add=(id='new-model',extra=[],overrides={})=>run(['models','mlx-vlm','--add-local',id,'--source',source,...extra],overrides);
  const list=(provider='mlx-vlm',extra={})=>run(['models',provider,'--list'],extra);
  const plan=(provider='mlx-vlm',id='fixture-model',extra={})=>run([provider,'--model',id,'--plan'],extra);
  const providerFile=name=>path.join(repo,'providers',name+'.sh');
  const inventory=extra=>run(['_inventory'],extra);
  const route=extra=>{const r=run(['all','--check'],extra);return {r,routes:exists(routes)?JSON.parse(read(routes)):null};};
  return {base,repo,home,tools,tmp,source,gguf,file,env,entry,marker,routes,profile,save,add,list,plan,run,providerFile,inventory,route,lock:file+'.lock'};
}
const good=r=>assert.equal(r.status,0,r.stdout+r.stderr);
const bad=r=>assert.notEqual(r.status,0,'unexpected success: '+r.stdout+r.stderr);
function rows(r){good(r);return JSON.parse(r.stdout);}
function row(r,id){return rows(r).find(x=>x.id===id);}
function assertClean(f){assert.deepEqual(fs.readdirSync(path.dirname(f.file)),[path.basename(f.file)]);}
after(()=>fs.rmSync(temporary,{recursive:true,force:true}));

test('braced registry path is the same for shell catalog and Node plan',()=>{
  const f=fixture('template-path');f.save();
  const extra={CROUTER_LOCAL_MODELS_FILE:'${FIXTURE_PROFILE_DIR}/local-models.json',FIXTURE_PROFILE_DIR:path.dirname(f.file)};
  assert.ok(row(f.list('mlx-vlm',extra),'fixture-model'),'registered model omitted by shell catalog');
  assert.equal(rows(f.plan('mlx-vlm','fixture-model',extra)).model,'fixture-model');
});
test('non-exported config registry path is respected by registration and catalog',()=>{
  const f=fixture('config-path');
  put(path.join(f.repo,'config.sh'),"CROUTER_LOCAL_MODELS_FILE='"+f.file+"'\n");
  good(f.add('from-config',[],{CROUTER_LOCAL_MODELS_FILE:undefined}));
  assert.ok(exists(f.file));assert.equal(JSON.parse(read(f.file)).models[0].id,'from-config');
  assert.ok(row(f.list('mlx-vlm',{CROUTER_LOCAL_MODELS_FILE:undefined}),'from-config'));
  assert.equal(exists(path.join(f.env.XDG_CONFIG_HOME,'crouter','local-models.json')),false);
});
test('non-regular or dangling registry is not silently treated as no local profiles',()=>{
  const f=fixture('nonregular');fs.mkdirSync(f.file);
  bad(f.list());fs.rmdirSync(f.file);fs.symlinkSync(path.join(f.base,'unavailable'),f.file);bad(f.list());
});
test('profile registry final symlink cannot be silently replaced by a regular file',()=>{
  const f=fixture('symlink'),other=path.join(f.base,'actual.json'),old=encode([f.profile()]);put(other,old);fs.symlinkSync(other,f.file);
  bad(f.add());assert.equal(fs.lstatSync(f.file).isSymbolicLink(),true);assert.equal(read(other),old);
});
test('profile registry hard link is not silently split from its original file',()=>{
  const f=fixture('hardlink'),other=path.join(f.base,'actual.json'),old=encode([f.profile()]);put(other,old);fs.linkSync(other,f.file);
  bad(f.add());assert.equal(fs.statSync(f.file).ino,fs.statSync(other).ino);assert.equal(read(other),old);
});
test('registry changed during descriptor read cannot be published as a stale catalog snapshot',()=>{
  const f=fixture('read-race');f.save();
  bad(f.list('mlx-vlm',{TEST_PROFILE_FAULT:'replace-during-read'}));
  assert.ok(JSON.parse(read(f.file)).models.some(p=>p.id==='later-model'));
});
test('writer preimage identity change with equal bytes is not overwritten',()=>{
  const f=fixture('equal-preimage');f.save();const old=read(f.file);
  bad(f.add('new-model',[],{TEST_PROFILE_FAULT:'same-bytes-preimage'}));
  assert.equal(read(f.file),old);assertClean(f);
});
test('writer rename no-op cannot return success or leave staged artifacts',()=>{
  const f=fixture('noop-rename');f.save();const old=read(f.file);
  bad(f.add('new-model',[],{TEST_PROFILE_FAULT:'noop-rename'}));assert.equal(read(f.file),old);assertClean(f);
});
test('rename-after-error compensates owned installation with exact original mode',()=>{
  const f=fixture('after-error');f.save(undefined,0o640);const old=read(f.file);
  bad(f.add('new-model',[],{TEST_PROFILE_FAULT:'after-rename-error'}));
  assert.equal(read(f.file),old);assert.equal(mode(f.file),0o640);assertClean(f);
});
test('unverified foreign publication preserves replacement and recovery lock',()=>{
  const f=fixture('foreign-publication');f.save();
  bad(f.add('new-model',[],{TEST_PROFILE_FAULT:'foreign-publication'}));
  assert.equal(JSON.parse(read(f.file)).models[0].id,'foreign-update');assert.equal(exists(f.lock),true);
});
test('foreign lock replacement with identical bytes is not retired or used for commit',()=>{
  const f=fixture('lock-replacement');f.save();const old=read(f.file);
  bad(f.add('new-model',[],{TEST_PROFILE_FAULT:'lock-replacement'}));assert.equal(read(f.file),old);assert.equal(exists(f.lock),true);
});
test('candidate source disappearance during staging never becomes a registered model',()=>{
  const f=fixture('source-disappeared');f.save();const old=read(f.file);
  const result=f.run(['models','llama-cpp','--add-local','new-gguf','--source',f.gguf],{TEST_PROFILE_FAULT:'source-removed',TEST_PROFILE_SOURCE:f.gguf});
  bad(result);assert.equal(read(f.file),old);assertClean(f);
});
test('registration enforces exact private output mode under restrictive umask',()=>{
  const f=fixture('umask');f.save();
  good(f.add('new-model',[],{TEST_PROFILE_FAULT:'restrictive-umask'}));
  assert.equal(mode(f.file),0o600);assertClean(f);
});
test('unresolved local writer barrier cannot be mistaken for a readable registry',()=>{
  const f=fixture('interrupted-lock');f.save();put(f.lock,'interrupted fixture writer');
  bad(f.list());bad(f.plan());assert.equal(read(f.lock),'interrupted fixture writer');
});
test('all registered model IDs reject empty and dot path segments',()=>{
  const f=fixture('ids');f.save();const old=read(f.file);
  for(const id of ['owner//model','owner/./model','owner/../model','/model','model/']){bad(f.add(id));assert.equal(read(f.file),old);}
});
test('registration rejects a supplied empty backend and known runtime-managed flags',()=>{
  const f=fixture('shared-validation');f.save();const old=read(f.file);
  for(const extra of [['--backend',''],['--arg=--models-dir','--arg',f.source],['--arg=--models-preset','--arg','fixture'],['--arg=--download']]){
    bad(f.add('new-model',extra));assert.equal(read(f.file),old);
  }
});
test('registered exact override cannot inherit legacy prefix context or effort',()=>{
  const f=fixture('legacy-limits');f.save([f.profile('fixture:variant',{effort:'high'})]);
  fs.appendFileSync(f.providerFile('mlx-vlm'),"\nMODEL_CONTEXT_OVERRIDES='fixture:=99999'\nMODEL_EFFORT_OVERRIDES='fixture:variant=max'\n");
  const p=rows(f.plan('mlx-vlm','fixture:variant'));assert.equal(p.contextTokens,null);assert.equal(p.effort,'high');
});
test('registered single-model endpoint owns all tier IDs even under provider tier preference',()=>{
  const f=fixture('tier-binding');f.save();
  const p=rows(f.plan('mlx-vlm','fixture-model',{CROUTER_MODEL_TIER_MODE:'provider'}));
  assert.ok(Object.values(p.tiers).every(id=>id==='fixture-model'),JSON.stringify(p.tiers));
});
test('regular catalog and passive home show exact local caps, not guessed/filtered values',()=>{
  const f=fixture('catalog-caps');f.save([f.profile('fixture-model',{contextTokens:8192,maxOutputTokens:16384,effort:'high'}),f.profile('fixture/batch-model')]);
  const models=rows(f.list()),known=models.find(m=>m.id==='fixture-model');
  assert.equal(known.context_length,8192);assert.equal(known.max_output_tokens,8192);assert.equal(known.effort,'high');
  assert.ok(models.some(m=>m.id==='fixture/batch-model'));
  const result=f.inventory();good(result);const provider=result.stdout.trim().split('\n').map(JSON.parse).find(p=>p.name==='mlx-vlm');
  assert.equal(provider.models.find(m=>m.id==='fixture-model').context_length,8192);
  assert.equal(provider.models.find(m=>m.id==='fixture-model').max_output_tokens,8192);
  assert.ok(provider.models.some(m=>m.id==='fixture/batch-model'));
});
test('unified registered primary replacement omits old caps; alternate retains explicit output',()=>{
  const f=fixture('route-caps');f.save([f.profile('inkling-2-mini:latest'),f.profile('fixture-alt',{contextTokens:8192,maxOutputTokens:4096,nativePort:19080,adapterPort:19081})]);
  fs.appendFileSync(f.providerFile('mlx-vlm'),'\nMAX_OUTPUT_TOKENS=5555\n');
  const {r,routes}=f.route();good(r);const route=routes.find(x=>x.prefix==='mlx-vlm');
  assert.equal(route.modelMetadata['inkling-2-mini:latest'],undefined);
  assert.deepEqual(route.modelMetadata['fixture-alt'],{context_length:8192,max_output_tokens:4096});
  assert.equal(route.modelEndpoints['fixture-alt'],'http://127.0.0.1:19081');
});
test('exact registered ID overrides a retired preset in both regular and unified directory',()=>{
  const f=fixture('retired-override');f.save([f.profile('fixture-retired',{contextTokens:4096})]);
  fs.appendFileSync(f.providerFile('mlx-vlm'),"\nMODEL_BLOCKED_IDS='fixture-retired unrelated-retired'\n");
  assert.ok(row(f.list(),'fixture-retired'));
  const {r,routes}=f.route();good(r);
  const route=routes.find(x=>x.prefix==='mlx-vlm');assert.ok(route.models.includes('fixture-retired'));assert.ok(!route.models.includes('unrelated-retired'));
});
test('registry revision change between directory load and provider plan refuses to select new source',()=>{
  const f=fixture('plan-revision');f.save([f.profile('fixture-model',{contextTokens:4096})]);
  bad(f.plan('mlx-vlm','fixture-model',{TEST_PROFILE_FAULT:'replace-profile'}));
  assert.equal(JSON.parse(read(f.file)).models[0].contextTokens,8192);
});
test('removing registered preset during selection never silently falls back to legacy launcher',()=>{
  const f=fixture('removed-preset');f.save([f.profile('inkling-2-mini:latest',{contextTokens:4096})]);
  bad(f.plan('mlx-vlm','inkling-2-mini:latest',{TEST_PROFILE_FAULT:'remove-profile'}));
  assert.deepEqual(JSON.parse(read(f.file)).models,[]);
});
test('multi-provider unified route construction rejects mixed local registry revisions',()=>{
  const f=fixture('mixed-unified');f.save();
  const {r}=f.route({TEST_PROFILE_FAULT:'mixed-unified'});bad(r);
  assert.ok(JSON.parse(read(f.file)).models.some(p=>p.id==='later-model'));
});

test('large valid profile inventory does not exceed the OS per-environment-value limit',()=>{
  const f=fixture('large-inventory'),models=Array.from({length:1000},(_,i)=>f.profile('local-'+String(i).padStart(4,'0')+'-'+('x'.repeat(180))));
  const data=encode(models);assert.ok(Buffer.byteLength(data)<1048576);
  assert.ok(Buffer.byteLength(models.map(x=>x.id).join(' '))>131072,'fixture must exceed typical Linux per-argument ceiling');
  f.save(models);
  for(const extra of [{},{MODEL_ALIASES:'inherited',_LOCAL_REGISTERED_IDS:'inherited',_LOCAL_MODEL_PLAN:'inherited'}]){
    const result=f.list('mlx-vlm',extra);good(result);
    const actual=JSON.parse(result.stdout);
    assert.equal(actual.filter(m=>m.id.startsWith('local-')).length,1000);
    assert.ok(actual.some(m=>m.id===models[999].id));
  }
});
test('local-json refuses a profile change between shell declaration and metadata consumer',()=>{
  const f=fixture('local-json-revision');f.save([f.profile('fixture-splash',{provider:'splash',contextTokens:4096})]);
  bad(f.run(['models','--local-json'],{TEST_PROFILE_FAULT:'replace-profile'}));
  assert.equal(JSON.parse(read(f.file)).models[0].contextTokens,8192);
});
test('home inventory refuses a mixed registry revision rather than quietly omitting a provider',()=>{
  const f=fixture('home-revision');f.save([f.profile('fixture-model',{contextTokens:4096})]);
  bad(f.inventory({TEST_PROFILE_FAULT:'replace-profile'}));
  assert.equal(JSON.parse(read(f.file)).models[0].contextTokens,8192);
});
test('selection launched from an earlier home inventory cannot use a later replacement',()=>{
  const f=fixture('home-child-revision');f.save([f.profile('fixture-model',{contextTokens:4096})]);
  const inventory=f.inventory();good(inventory);
  const provider=inventory.stdout.trim().split('\n').map(JSON.parse).find(p=>p.name==='mlx-vlm');
  assert.match(provider.localProfileRevision,/^[a-f0-9]{64}$/);
  f.save([f.profile('fixture-model',{contextTokens:8192})]);
  bad(f.plan('mlx-vlm','fixture-model',{CROUTER_EXPECTED_LOCAL_PROFILE_REVISION:provider.localProfileRevision}));
  assert.equal(rows(f.plan()).contextTokens,8192);
});
test('catalog set cannot persist a replacement that appears just before the apply-only child',()=>{
  const f=fixture('set-child-revision');f.save([f.profile('fixture-model',{contextTokens:4096})]);
  bad(f.run(['models','mlx-vlm','--set','fixture-model'],{TEST_PROFILE_FAULT:'replace-before-apply'}));
  assert.equal(JSON.parse(read(f.file)).models[0].contextTokens,8192);
  assert.equal(exists(path.join(f.env.XDG_STATE_HOME,'crouter','selection-mlx-vlm.json')),false);
  assert.equal(exists(path.join(f.env.XDG_STATE_HOME,'crouter','last-model-mlx-vlm')),false);
});
test('intentional source and configuration directory aliases still resolve to the chosen local location',()=>{
  const f=fixture('directory-alias'),sourceAlias=path.join(f.base,'source-alias'),parentAlias=path.join(f.base,'config-alias');
  fs.symlinkSync(f.source,sourceAlias);fs.symlinkSync(path.dirname(f.file),parentAlias);
  const result=f.run(['models','mlx-vlm','--add-local','alias-model','--source',sourceAlias],{CROUTER_LOCAL_MODELS_FILE:path.join(parentAlias,path.basename(f.file))});
  good(result);assert.equal(JSON.parse(result.stdout).source,fs.realpathSync(f.source));
  assert.equal(JSON.parse(read(f.file)).models[0].source,sourceAlias);
  assert.equal(fs.lstatSync(parentAlias).isSymbolicLink(),true);assert.equal(mode(f.file),0o600);
});

test('redirected registry directory alias cannot commit to a stale physical destination or leak its lock',()=>{
  const f=fixture('redirected-registry'),alias=path.join(f.base,'profile-alias'),other=path.join(f.base,'other-profiles');
  f.save();const old=read(f.file);fs.mkdirSync(other);fs.symlinkSync(path.dirname(f.file),alias);
  bad(f.add('new-model',[],{CROUTER_LOCAL_MODELS_FILE:path.join(alias,path.basename(f.file)),TEST_PROFILE_FAULT:'alias-redirection',TEST_PROFILE_ALIAS:alias,TEST_PROFILE_OTHER:other}));
  assert.equal(fs.realpathSync(alias),other);assert.equal(read(f.file),old);assertClean(f);
  assert.deepEqual(fs.readdirSync(other),[]);
});
test('candidate lost immediately after publication triggers owned preimage restoration',()=>{
  const f=fixture('source-after-publication');f.save(undefined,0o640);const old=read(f.file);
  const result=f.run(['models','llama-cpp','--add-local','new-gguf','--source',f.gguf],{TEST_PROFILE_FAULT:'source-removed-after',TEST_PROFILE_SOURCE:f.gguf});
  bad(result);assert.equal(exists(f.gguf),false);assert.equal(read(f.file),old);assert.equal(mode(f.file),0o640);assertClean(f);
});
