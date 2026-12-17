'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const profiles=require('../lib/local-model-profiles.js');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-profiles-'));
const file=path.join(root,'models.json'),model=path.join(root,'model'),draft=path.join(root,'draft'),gguf=path.join(root,'model.gguf'),projector=path.join(root,'mmproj.gguf');
fs.mkdirSync(model);fs.mkdirSync(draft);fs.writeFileSync(gguf,'fixture');fs.writeFileSync(projector,'projector');
fs.writeFileSync(path.join(model,'config.json'),JSON.stringify({max_position_embeddings:1000000}));
const env={HOME:root,CROUTER_LOCAL_MODELS_FILE:file,MODEL_LIBRARY_ROOT:root};
const base={provider:'mlx-vlm',id:'arbitrary-second-model',source:'${MODEL_LIBRARY_ROOT}/model'};
const write=models=>fs.writeFileSync(file,JSON.stringify({schema:1,models}));
const rejects=(profile,pattern)=>{write([profile]);assert.throws(()=>profiles.resolveProfile(profile.provider||'mlx-vlm',profile.id||'x',env),pattern);};
let groups=0;const ok=message=>{groups++;console.log('ok '+message);};
try {
 assert.deepEqual(profiles.loadProfiles(env),[]);assert.deepEqual(profiles.listProfiles('mlx-vlm',env),[]);assert.equal(profiles.resolveProfile('mlx-vlm','missing',env),null);ok('missing configuration is empty, unknown model is absent');
 write([base]);assert.equal(profiles.loadProfiles(env).length,1);const generic=profiles.resolveProfile('mlx-vlm',base.id,env);assert.equal(generic.source,fs.realpathSync(model));assert.equal(generic.backend,'mlx-vlm');assert.equal(generic.contextTokens,null);assert.equal(generic.maxOutputTokens,null);assert.equal(generic.effort,null);assert.deepEqual(generic.extraArgs,[]);assert.equal(generic.python,'python3');assert.equal(generic.nativePort,8082);assert.equal(generic.adapterPort,11440);assert.match(generic.profileSha256,/^[a-f0-9]{64}$/);assert.equal(generic.profileSha256,profiles.resolveProfile('mlx-vlm',base.id,env).profileSha256);ok('arbitrary model resolves without invented context, sampler or tuning');
 write([{...base,id:'unmounted',source:'${UNSET_LIBRARY}/unavailable'}]);assert.deepEqual(profiles.listProfiles('mlx-vlm',env),['unmounted']);assert.deepEqual(profiles.catalogProfiles('mlx-vlm',env),[{id:'unmounted',url:'http://127.0.0.1:11440',contextTokens:null,maxOutputTokens:null,effort:null}]);assert.throws(()=>profiles.resolveProfile('mlx-vlm','unmounted',env),/unset environment/);ok('catalog needs neither mounted model source nor environment expansion');
 const tuned={...base,id:'my-tuned-model',contextTokens:32768,maxOutputTokens:8192,effort:'high',extraArgs:['--prefill-step-size','512','--kv-bits','8']};write([base,tuned]);assert.deepEqual(profiles.resolveProfile('mlx-vlm',tuned.id,env).extraArgs,tuned.extraArgs);assert.deepEqual(profiles.resolveProfile('mlx-vlm',base.id,env).extraArgs,[]);assert.notEqual(profiles.resolveProfile('mlx-vlm',tuned.id,env).profileSha256,generic.profileSha256);ok('explicit model tuning is preserved and does not leak to another model');
 write([base,base]);assert.throws(()=>profiles.loadProfiles(env),/duplicate/);write([base,{...base,provider:'splash'}]);assert.equal(profiles.loadProfiles(env).length,2);ok('duplicates are scoped by provider and model');
 for(const invalid of [{...base,backend:'llama-cpp'},{...base,provider:'bonsai'},{...base,provider:'ollama'}])rejects(invalid,/backend|provider/);write([{...base,provider:'bonsai',backend:'mlx-vlm'}]);assert.equal(profiles.resolveProfile('bonsai',base.id,env).backend,'mlx-vlm');ok('backend identity is strict and Bonsai requires an explicit supported backend');
 for(const invalid of [{...base,token:'secret'},{...base,url:'https://example.com'},{...base,contextTokens:0},{...base,contextTokens:Infinity},{...base,maxOutputTokens:true},{...base,nativePort:65536},{...base,nativePort:11440},{...base,effort:'guess'},{...base,id:'model with spaces'},{...base,id:'bad\nmodel'},{...base,source:'https://example.com/model'},{...base,source:'~/model'},{...base,binary:'python -c code'}])rejects(invalid,/Invalid local model/);ok('unknown fields, credentials, malformed IDs, paths and limits fail closed');
 for(const extraArgs of [['--model',model],['--model='+model],['-m'+model],['--host','0.0.0.0'],['--hos','0.0.0.0'],['--por=9999'],['-aother'],['--'],['--port=9999'],['--alias','other'],['--served-model-name','other'],['--draft-model',draft],['--api-key','secret'],['--log-file','private.log'],['--server-command','sh'],['--hf-repo','owner/repo'],['--help'],['--some-option','https://outside.invalid'],['--some-option','bad\nvalue']])rejects({...base,extraArgs},/extraArgs/);ok('extra arguments cannot replace source, identity, transport, credentials or launch mode');
 rejects({...base,source:gguf},/source type/);rejects({...base,draft:gguf},/source type/);rejects({provider:'llama-cpp',id:'file-model',source:model},/source type/);rejects({...base,source:path.join(root,'missing')},/unavailable/);ok('source and draft types/existence are checked at resolve');
 write([{provider:'llama-cpp',id:'file-model',source:gguf,draft:gguf,mmproj:projector,binary:process.execPath,extraArgs:['--spec-type','draft-dflash2']}]);const llama=profiles.resolveProfile('llama-cpp','file-model',env);assert.equal(llama.source,fs.realpathSync(gguf));assert.equal(llama.draft,fs.realpathSync(gguf));assert.equal(llama.mmproj,fs.realpathSync(projector));assert.equal(llama.binary,fs.realpathSync(process.execPath));const before=llama.profileSha256;fs.appendFileSync(gguf,'newstat');assert.notEqual(before,profiles.resolveProfile('llama-cpp','file-model',env).profileSha256);ok('GGUF bindings and executable paths are retained; source stats bind profile hash');
 rejects({...base,mmproj:projector},/does not use/);rejects({...base,binary:process.execPath},/python field/);rejects({provider:'llama-cpp',id:'draft-without-policy',source:gguf,draft:gguf},/requires explicit/);rejects({provider:'llama-cpp',id:'wrong-program-field',source:gguf,python:process.execPath},/uses binary/);ok('unsupported projector, ignored executable fields and unconfigured draft policy fail before registration');
 for(const id of ['owner//model','owner/./model','owner/../model','/model']) rejects({provider:'splash',id,source:model},/path segments/);rejects({...base,id:'-looks-like-a-flag'},/invalid model ID/);ok('unlaunchable public names fail during profile validation');
 const nonexec=path.join(root,'non-executable');fs.writeFileSync(nonexec,'fixture',{mode:0o600});rejects({...base,python:nonexec},/not executable/);ok('absolute executable bindings must be executable files');
 write([{provider:'splash',id:'owner/model',source:model,draft,nativePort:11590,adapterPort:11591,contextTokens:262144}]);assert.equal(profiles.resolveProfile('splash','owner/model',env).binary,'splash');assert.equal(profiles.catalogProfiles('splash',env)[0].url,'http://127.0.0.1:11590');ok('Splash catalog uses native port while other backends use adapter port');
 fs.writeFileSync(file,JSON.stringify({schema:2,models:[]}));assert.throws(()=>profiles.loadProfiles(env),/schema 1/);fs.writeFileSync(file,'not JSON');assert.throws(()=>profiles.loadProfiles(env),/not valid JSON/);ok('schema and JSON errors are explicit');
 write([base]);const executable=path.resolve(__dirname,'../lib/local-model-profiles.js');let child=spawnSync(process.execPath,[executable,'resolve','mlx-vlm','unknown'],{env:{...process.env,...env},encoding:'utf8'});assert.equal(child.status,3);assert.equal(child.stdout,'');child=spawnSync(process.execPath,[executable,'catalog','mlx-vlm'],{env:{...process.env,...env},encoding:'utf8'});assert.equal(child.status,0,child.stderr);assert.equal(JSON.parse(child.stdout)[0].id,base.id);child=spawnSync(process.execPath,[executable,'list','mlx-vlm'],{env:{...process.env,...env},encoding:'utf8'});assert.equal(child.status,0);assert.equal(child.stdout,base.id);ok('CLI list/catalog/resolve are pure and absent resolution uses exit 3');

 const registrationHome=path.join(root,'registration home'),spaceModel=path.join(root,'model with spaces');fs.mkdirSync(registrationHome);fs.mkdirSync(spaceModel);
 const registerEnv={...process.env,HOME:registrationHome,XDG_CONFIG_HOME:path.join(registrationHome,'config'),CROUTER_LOCAL_MODELS_FILE:''};
 const registerFile=path.join(registerEnv.XDG_CONFIG_HOME,'crouter','local-models.json');
 const invoke=args=>spawnSync(process.execPath,[executable,'register',...args],{env:registerEnv,encoding:'utf8'});
 let registered=invoke(['mlx-vlm','second-generic-model','--source',spaceModel]);assert.equal(registered.status,0,registered.stderr);
 let receipt=JSON.parse(registered.stdout);assert.equal(receipt.source,fs.realpathSync(spaceModel));assert.equal(receipt.tuning,'auto');assert.equal(receipt.started,false);
 assert.equal(fs.statSync(registerFile).mode&0o777,0o600);assert.equal(fs.statSync(path.dirname(registerFile)).mode&0o777,0o700);
 const registeredPlan=profiles.resolveProfile('mlx-vlm','second-generic-model',registerEnv);assert.equal(registeredPlan.contextTokens,null);assert.deepEqual(registeredPlan.extraArgs,[]);ok('registration handles source paths with spaces and writes private auto profile without starting a backend');
 const selection=path.join(registrationHome,'selection-sentinel');fs.writeFileSync(selection,'preserve selected/default model');
 registered=invoke(['llama-cpp','another-model','--source',gguf,'--context','32768','--arg=--temp','--arg','0.7']);assert.equal(registered.status,0,registered.stderr);assert.equal(JSON.parse(registered.stdout).tuning,'custom');
 let document=JSON.parse(fs.readFileSync(registerFile));const other=document.models.find(x=>x.id==='another-model');
 registered=invoke(['mlx-vlm','second-generic-model','--source',spaceModel,'--replace','--max-output','8192','--arg=--prefill-step-size','--arg','512']);assert.equal(registered.status,0,registered.stderr);
 document=JSON.parse(fs.readFileSync(registerFile));assert.deepEqual(document.models.find(x=>x.id==='another-model'),other);assert.equal(document.models.find(x=>x.id==='second-generic-model').maxOutputTokens,8192);assert.equal(fs.readFileSync(selection,'utf8'),'preserve selected/default model');ok('exact replacement preserves other models and unrelated selection state');
 const beforeRegister=fs.readFileSync(registerFile,'utf8');
 for(const args of [
  ['mlx-vlm','second-generic-model','--source',spaceModel],
  ['mlx-vlm','bad','--source',path.join(root,'missing')],
  ['mlx-vlm','bad','--source',spaceModel,'--source',spaceModel],
  ['mlx-vlm','bad','--source',spaceModel,'--context','01'],
  ['mlx-vlm','bad','--source',spaceModel,'--native-port','0'],
  ['mlx-vlm','bad','--source',spaceModel,'--unknown-option','value'],
  ['mlx-vlm','bad','--source',spaceModel,'--arg=--host','--arg','0.0.0.0'],
  ['openrouter','bad','--source',spaceModel],
  ['mlx-vlm','bad','--source',spaceModel,'--replace','--replace']
 ]) {registered=invoke(args);assert.notEqual(registered.status,0,registered.stdout);assert.equal(fs.readFileSync(registerFile,'utf8'),beforeRegister);}
 assert.equal(fs.existsSync(registerFile+'.lock'),false);ok('duplicate, invalid source, invalid tuning and malformed registration never mutate configuration');
 fs.writeFileSync(registerFile+'.lock','different writer',{flag:'wx',mode:0o600});registered=invoke(['mlx-vlm','competing','--source',spaceModel]);assert.notEqual(registered.status,0);assert.match(registered.stderr,/locked by another writer/);assert.equal(fs.readFileSync(registerFile,'utf8'),beforeRegister);assert.equal(fs.readFileSync(registerFile+'.lock','utf8'),'different writer');fs.unlinkSync(registerFile+'.lock');ok('competing writer is rejected without removing its lock or overwriting profiles');

 // Exercise the public shell entry point with a real file, not only the JS helper.
 const cli=path.resolve(__dirname,'../bin/crouter');
 const cliEnv={PATH:process.env.PATH,NODE_BIN:process.execPath,HOME:registrationHome,
  XDG_CONFIG_HOME:registerEnv.XDG_CONFIG_HOME,XDG_STATE_HOME:path.join(registrationHome,'state')};
 const cliAdd=(id,...args)=>spawnSync(cli,['models','mlx-vlm','--add-local',id,'--source',spaceModel,...args],
  {cwd:registrationHome,env:cliEnv,encoding:'utf8'});
 const utf8Fixture=suffix=>Buffer.concat([
  Buffer.from('{"schema":1,"models":[{"provider":"mlx-vlm","id":"existing","source":"/fixture/models/'),
  suffix,Buffer.from('"}]}\n')
 ]);
 for(const raw of [Buffer.from([0xff]),Buffer.from([0xe4,0xb8])]) {
  const corrupt=utf8Fixture(raw);fs.writeFileSync(registerFile,corrupt);
  for(const [id,args] of [['fresh',[]],['existing',['--replace']]]) {
   const result=cliAdd(id,...args);
   assert.equal(result.status,1,result.stdout||result.stderr);
   assert.match(result.stderr,/not valid UTF-8/);
   assert.deepEqual(fs.readFileSync(registerFile),corrupt);
   assert.deepEqual(fs.readdirSync(path.dirname(registerFile)),['local-models.json']);
  }
 }
 fs.writeFileSync(registerFile,utf8Fixture(Buffer.from('中文�')));
 const result=cliAdd('fresh');assert.equal(result.status,0,result.stderr);
 const updated=JSON.parse(fs.readFileSync(registerFile,'utf8'));
 assert.equal(updated.models[0].source,'/fixture/models/中文�');
 assert.deepEqual(updated.models.map(x=>x.id),['existing','fresh']);
 ok('public registration rejects invalid UTF-8 without rewriting bytes, but preserves literal Unicode replacement characters');
 console.log('PASS local model profiles '+groups+' groups');
} finally {fs.rmSync(root,{recursive:true,force:true});}
