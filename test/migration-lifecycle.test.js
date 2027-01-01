'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const {test,after}=require('node:test');
const root=path.resolve(__dirname,'..'),codec=require('../lib/migration-archive.js');
const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'migration-lifecycle-')));
const password='fixture migration passphrase 891!';
const shell=process.env.TEST_SHELL||'sh';
const exists=file=>fs.existsSync(file);
const read=file=>fs.readFileSync(file,'utf8');
const mode=file=>fs.statSync(file).mode&0o777;
function put(file,bytes,permissions=0o600){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,bytes);fs.chmodSync(file,permissions);}
function encoded(area,name,data){return {area,name,data:Buffer.from(data).toString('base64')};}
function manifest(f,changes={}){
    return {format:1,source:{root:f.repo,home:f.home,state:f.state,userState:f.user},files:[],keys:[],env:[],notes:[],...changes};
}
const demo="PROVIDER_NAME='demo'\nBASE_URL='https://demo.invalid'\nMODEL='demo-model'\nAUTH_MODE='surfaces'\nPLAN_URL='https://plan.invalid'\nPLAN_KEYS='fixture-plan'\nAPI_URL='https://api.invalid'\nAPI_KEYS='fixture-api'\n";
const fakeSecurity=`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const base=process.env.FIXTURE_BASE, keys=process.env.FAKE_KEYS, log=process.env.ARGV_LOG;
if(!base||keys!==path.join(base,'keys')||!base.includes('migration-lifecycle-'))process.exit(90);
const args=process.argv.slice(2),service=args[args.indexOf('-s')+1];
if(!/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255}$/.test(service))process.exit(91);
fs.appendFileSync(log,JSON.stringify(args)+'\\n');
const file=path.join(keys,service);
if(args[0]==='find-generic-password'){
  if(!fs.existsSync(file))process.exit(44);
  if(!args.includes('-w')&&process.env.FAULT_NATIVE_METADATA===service)process.exit(44);
  if(args.includes('-w')){
    if(process.env.FAULT_READ_BLOCK===service){
      fs.writeFileSync(path.join(base,'read-blocked'),'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,400);
    }
    if(process.env.FAULT_EXPORT_EDIT===service){
      const target=path.join(base,'repo','config.sh');
      fs.writeFileSync(target,'# independently updated during capture\\n');
    }
    if(process.env.FAULT_USER_EDIT===service)fs.writeFileSync(path.join(base,'home','state','crouter','selection'),'other\\n');
    if(process.env.FAULT_ADD_PROVIDER===service)fs.writeFileSync(path.join(base,'repo','providers','new.sh'),'# independently added provider\\n');
    process.stdout.write(fs.readFileSync(file));
  }
}else if(args[0]==='delete-generic-password'){
  if(!fs.existsSync(file))process.exit(44);
  fs.unlinkSync(file);
}else process.exit(92);
`;
const fakeExpect=`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const keys=process.env.FAKE_KEYS, service=process.env.CR_KEYCHAIN_SERVICE, value=process.env.CR_KEYCHAIN_SECRET;
if(!keys||!keys.includes('migration-lifecycle-')||path.basename(keys)!=='keys'||!(/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255}$/.test(service)))process.exit(90);
if(process.env.FAIL_SERVICE===service){
  if(process.env.WRONG_SERVICE){fs.writeFileSync(path.join(keys,'fixture-plan'),'foreign-native-edit');}
  process.exit(1);
}
fs.writeFileSync(path.join(keys,service),value,{mode:0o600});
`;
const faultModule=`
const fs=require('node:fs'),path=require('node:path');
const repo=process.env.FIXTURE_REPO, keys=process.env.FAKE_KEYS, fault=process.env.FAULT_KIND;
if(repo&&repo.includes('migration-lifecycle-')&&fault&&process.argv[1]===path.join(repo,'lib/device-migration.js')){
 const rename=fs.renameSync,link=fs.linkSync,write=fs.writeFileSync,unlink=fs.unlinkSync;
 const config=path.join(repo,'config.sh'), provider=path.join(repo,'providers/demo.sh'), portable=path.join(repo,'.state','migration-credentials.json');
 const context=path.join(path.dirname(repo),'home','state','crouter','demo-context');
 const boom=()=>Object.assign(new Error('synthetic disk fault'),{code:'EIO'});
 let used=false;
 fs.linkSync=function(src,dest){
  const result=link.apply(this,arguments);
  if(!used&&dest.includes('/migration-backups/')&&dest.endsWith('.crm')){
   if(fault==='preimage-file'){used=true;write(config,'# foreign update before commit\\n');}
   if(fault==='preimage-native'){used=true;write(path.join(keys,'fixture-plan'),'foreign-native-edit');}
   if(fault==='backup-noop'){used=true;fs.unlinkSync(dest);}
  }
  return result;
 };
 fs.renameSync=function(src,dest){
  if(!used&&dest===config&&fault==='noop-rename'){used=true;return;}
  if(!used&&dest===portable&&fault==='portable-noop'){used=true;return;}
  if(!used&&dest===config&&fault==='corrupt-success'){used=true;const result=rename.apply(this,arguments);write(dest,'# unreadable publication\\n');return result;}
  if(!used&&dest===provider&&fault==='foreign-rollback'){used=true;const replacement=path.join(repo,'outside-config');write(replacement,'# unrelated new owner\\n');rename(replacement,config);throw boom();}
  if(!used&&dest===provider&&fault==='rename-after-error'){used=true;rename.apply(this,arguments);throw boom();}
  if(!used&&dest===provider&&fault==='backup-disappears'){used=true;const dir=path.join(repo,'.state','migration-backups');for(const item of fs.readdirSync(dir))if(item.endsWith('.crm'))unlink(path.join(dir,item));}
  return rename.apply(this,arguments);
 };
 fs.unlinkSync=function(file){
  if(!used&&file===context&&fault==='context-noop'){used=true;return;}
  if(!used&&file===context&&fault==='context-after-error'){used=true;unlink.apply(this,arguments);throw boom();}
  return unlink.apply(this,arguments);
 };
 if(fault==='restrictive-umask')process.umask(0o277);
}
`;
let sequence=0;
function fixture(label){
    const base=path.join(temporary,String(++sequence)+'-'+label),repo=path.join(base,'repo'),home=path.join(base,'home'),tools=path.join(base,'tools'),keys=path.join(base,'keys'),tmp=path.join(base,'tmp');
    for(const dir of [repo,home,tools,keys,tmp,path.join(repo,'providers')])fs.mkdirSync(dir,{recursive:true,mode:0o700});
    for(const name of ['bin','lib'])fs.cpSync(path.join(root,name),path.join(repo,name),{recursive:true});
    put(path.join(repo,'VERSION'),'fixture\n');put(path.join(tools,'security'),fakeSecurity,0o700);put(path.join(tools,'expect'),fakeExpect,0o700);
    put(path.join(tools,'claude'),'#!/bin/sh\nexit 0\n',0o700);put(path.join(tools,'curl'),'#!/bin/sh\nexit 95\n',0o700);
    const preload=path.join(base,'fault.js');put(preload,faultModule);
    const entry=path.join(repo,'bin/crouter'),state=path.join(repo,'.state'),user=path.join(home,'state','crouter'),log=path.join(base,'native.log');
    const env={PATH:tools+path.delimiter+path.dirname(process.execPath)+path.delimiter+'/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,USER:'fixture',NODE_BIN:process.execPath,CLAUDE_BIN:path.join(tools,'claude'),XDG_STATE_HOME:path.join(home,'state'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),TMPDIR:tmp,FIXTURE_BASE:base,FIXTURE_REPO:repo,FAKE_KEYS:keys,ARGV_LOG:log,FAIL_ONCE:path.join(base,'native-once'),NODE_OPTIONS:'--require='+preload};
    function run(args,extra={},input=password+'\n'){
        const result=cp.spawnSync(shell,[entry,...args],{encoding:'utf8',input,env:{...env,...extra},timeout:20000});
        if(result.error)throw result.error;
        return result;
    }
    function archive(payload=manifest({repo,home,state,user}),file=path.join(base,'transfer.crm')){put(file,codec.seal(payload,password));return file;}
    const importFile=(file,extra={},opts=['--yes','--portable'])=>run(['migrate','import',file,'--password-stdin',...opts],extra);
    const verifyFile=(file,extra={},opts=['--portable'])=>run(['migrate','verify',file,'--password-stdin',...opts],extra);
    const exportFile=(file=path.join(base,'export.crm'),extra={})=>run(['migrate','export',file,'--password-stdin'],extra);
    return {base,repo,home,tools,keys,tmp,preload,entry,state,user,log,env,run,archive,importFile,verifyFile,exportFile,config:path.join(repo,'config.sh'),provider:path.join(repo,'providers/demo.sh'),credentialLock:path.join(state,'.credential-write.lock'),stateLock:path.join(user,'.model-state.lock'),portable:path.join(state,'migration-credentials.json'),envJson:path.join(state,'migration-environment.json'),envSh:path.join(state,'migration-env.sh'),registry:path.join(state,'keypools/demo.tsv'),backups:path.join(state,'migration-backups'),key:service=>path.join(keys,service)};
}
const good=r=>assert.equal(r.status,0,r.stdout+r.stderr);
const bad=r=>assert.notEqual(r.status,0,'unexpected successful migration: '+r.stdout+r.stderr);
function payload(f,changes={}){return manifest(f,{files:[encoded('root','config.sh','# new config\n'),encoded('provider','demo.sh',demo)],...changes});}
function readArchive(f,file){return codec.open(fs.readFileSync(file),password);}
function putEnv(f,entries){put(f.envJson,JSON.stringify(Object.fromEntries(entries.map(x=>[x.name,x.value]))));put(f.envSh,codec.environmentShell({env:entries}));}
after(()=>fs.rmSync(temporary,{recursive:true,force:true}));

test('manifest service and environment identities require actual strings',()=>{
  const f=fixture('identity-types');
  for(const changes of [{keys:[{service:123,value:'synthetic'}]},{keys:[{service:['fixture-plan'],value:'synthetic'}]},{env:[{name:['DEMO_KEY'],value:'synthetic'}]}]){
    const p=payload(f,changes);
    assert.throws(()=>codec.validate(p),/invalid/);
    bad(f.importFile(f.archive(p)));
    assert.equal(exists(f.state),false);
  }
});
test('manifest registry cannot reference a missing packaged credential',()=>{
  const f=fixture('registry-missing');
  const p=payload(f,{files:[encoded('provider','demo.sh',demo),encoded('registry','demo.tsv','plan\tfixture-plan\n')]});
  bad(f.importFile(f.archive(p)));assert.equal(exists(f.provider),false);assert.equal(exists(f.state),false);
});
test('import overlays environment metadata rather than losing unrelated destination values',()=>{
  const f=fixture('environment-merge');putEnv(f,[{name:'UNRELATED_KEY',value:'keep-this'},{name:'DEMO_KEY',value:'old'}]);
  const file=f.archive(payload(f,{env:[{name:'DEMO_KEY',value:'new'}]}));good(f.importFile(file));good(f.verifyFile(file));
  assert.deepEqual(JSON.parse(read(f.envJson)),{UNRELATED_KEY:'keep-this',DEMO_KEY:'new'});
  assert.match(read(f.envSh),/UNRELATED_KEY/);
});
test('export rejects corrupt environment loader/metadata instead of capturing stale aliases',()=>{
  const f=fixture('corrupt-env');putEnv(f,[{name:'DEMO_KEY',value:'stale-value'}]);put(f.envSh,'# unrelated loader\n');
  put(f.provider,"AUTH_MODE='env'\nAUTH_REFERENCE='DEMO_KEY'\n");put(path.join(f.user,'selection'),'demo\n');
  bad(f.exportFile());assert.equal(exists(path.join(f.base,'export.crm')),false);
});
test('import refuses to overwrite the encrypted input archive itself',()=>{
  const f=fixture('archive-collision'),file=f.archive(payload(f),f.config),old=fs.readFileSync(file);
  bad(f.importFile(file));assert.deepEqual(fs.readFileSync(file),old);assert.equal(exists(f.provider),false);
});
test('after backup publication an independently edited destination file is not overwritten',()=>{
  const f=fixture('file-preimage');put(f.config,'# original\n');
  bad(f.importFile(f.archive(payload(f)),{FAULT_KIND:'preimage-file'}));
  assert.equal(read(f.config),'# foreign update before commit\n');assert.equal(exists(f.provider),false);assert.equal(exists(f.credentialLock),false);
});
test('after backup publication an independently edited native preimage is not overwritten',()=>{
  const f=fixture('native-preimage');put(f.key('fixture-plan'),'old-native');
  const file=f.archive(payload(f,{keys:[{service:'fixture-plan',value:'new-native'}]}));
  bad(f.importFile(file,{FAULT_KIND:'preimage-native'},['--yes']));
  assert.equal(read(f.key('fixture-plan')),'foreign-native-edit');assert.equal(exists(f.config),false);assert.equal(exists(f.credentialLock),false);
});
test('silent filesystem rename result is verified and not reported as imported',()=>{
  const f=fixture('rename-noop');put(f.config,'# original\n',0o640);
  bad(f.importFile(f.archive(payload(f)),{FAULT_KIND:'noop-rename'}));
  assert.equal(read(f.config),'# original\n');assert.equal(mode(f.config),0o640);assert.equal(exists(f.provider),false);
});
test('corrupt final publication is detected rather than claiming imported success',()=>{
  const f=fixture('corrupt-publication');put(f.config,'# original\n');
  const result=f.importFile(f.archive(payload(f)),{FAULT_KIND:'corrupt-success'});
  bad(result);assert.equal(exists(f.provider),false);assert.equal(exists(f.credentialLock),true);
  assert.equal(read(f.config),'# unreadable publication\n');
});
test('rollback never clobbers a replacement file it does not own and retains recovery barrier',()=>{
  const f=fixture('foreign-rollback');put(f.config,'# original\n');put(f.provider,'# original provider\n');
  const result=f.importFile(f.archive(payload(f)),{FAULT_KIND:'foreign-rollback'});
  bad(result);assert.equal(read(f.config),'# unrelated new owner\n');assert.equal(read(f.provider),'# original provider\n');assert.equal(exists(f.credentialLock),true);
  assert.match(result.stderr,/rollback needs attention/);
});
test('native rollback preserves a later unrelated credential edit and retains recovery barrier',()=>{
  const f=fixture('native-foreign-rollback');put(f.key('fixture-plan'),'old-plan');
  const file=f.archive(payload(f,{keys:[{service:'fixture-plan',value:'new-plan'},{service:'fixture-api',value:'new-api'}]}));
  const result=f.importFile(file,{FAIL_SERVICE:'fixture-api',WRONG_SERVICE:'fixture-api'},['--yes']);
  bad(result);assert.equal(read(f.key('fixture-plan')),'foreign-native-edit');assert.equal(exists(f.config),false);assert.equal(exists(f.credentialLock),true);
});
test('backup missing after acknowledged publication prevents any import mutation',()=>{
  const f=fixture('backup-noop');put(f.config,'# original\n');
  bad(f.importFile(f.archive(payload(f)),{FAULT_KIND:'backup-noop'}));
  assert.equal(read(f.config),'# original\n');assert.equal(exists(f.provider),false);
});
test('rename reporting failure after real installation restores every preimage and exact mode',()=>{
  const f=fixture('rename-after-error');put(f.config,'# original\n',0o640);put(f.provider,'# original provider\n',0o644);
  bad(f.importFile(f.archive(payload(f)),{FAULT_KIND:'rename-after-error'}));
  assert.equal(read(f.config),'# original\n');assert.equal(read(f.provider),'# original provider\n');
  assert.equal(mode(f.config),0o640);assert.equal(mode(f.provider),0o644);assert.equal(exists(f.credentialLock),false);
});
test('export detects config edit during external credential read and publishes no mixed archive',()=>{
  const f=fixture('export-revision');put(f.config,'# original\n');put(f.provider,demo);put(f.key('fixture-plan'),'synthetic-key');
  const file=path.join(f.base,'export.crm');bad(f.exportFile(file,{FAULT_EXPORT_EDIT:'fixture-plan'}));
  assert.equal(exists(file),false);assert.equal(read(f.config),'# independently updated during capture\n');
});
test('export rejects native metadata/secret disagreement rather than silently transferring it',()=>{
  const f=fixture('native-metadata');put(f.provider,demo);put(f.key('fixture-plan'),'synthetic-key');
  const file=path.join(f.base,'export.crm');bad(f.exportFile(file,{FAULT_NATIVE_METADATA:'fixture-plan'}));assert.equal(exists(file),false);
});
test('export and verify refuse an interrupted credential writer without replacing its lock',()=>{
  const f=fixture('writer-lock');put(f.provider,demo);
  const file=f.archive(payload(f,{files:[encoded('provider','demo.sh',demo)]}));
  const lock=JSON.stringify({pid:2147483647,token:'stale-fixture'});put(f.credentialLock,lock);
  bad(f.exportFile());bad(f.verifyFile(file));assert.equal(read(f.credentialLock),lock);assert.equal(exists(path.join(f.base,'export.crm')),false);
});
test('portable import refuses a foreign registered service binding in the destination',()=>{
  const f=fixture('foreign-registry');put(path.join(f.state,'keypools/foreign.tsv'),'api\tfixture-plan\n');
  put(f.portable,JSON.stringify({'fixture-plan':'foreign-value'}));
  const p=payload(f,{files:[encoded('provider','demo.sh',demo),encoded('registry','demo.tsv','plan\tfixture-plan\n')],keys:[{service:'fixture-plan',value:'imported-plan'}]});
  bad(f.importFile(f.archive(p)));assert.deepEqual(JSON.parse(read(f.portable)),{'fixture-plan':'foreign-value'});assert.equal(exists(f.provider),false);
});
test('verification refuses permissive imported credential file despite matching bytes',()=>{
  const f=fixture('verify-mode'),file=f.archive(payload(f,{keys:[{service:'fixture-plan',value:'synthetic-key'}]}));
  good(f.importFile(file));fs.chmodSync(f.portable,0o644);bad(f.verifyFile(file));
});
test('atomic archives and imported data use exact private mode under restrictive umask',()=>{
  const f=fixture('mode-umask');for(const d of [f.state,f.backups])fs.mkdirSync(d,{recursive:true,mode:0o700});
  const file=f.archive(payload(f));good(f.importFile(file,{FAULT_KIND:'restrictive-umask'}));
  assert.equal(mode(f.config),0o600);assert.equal(mode(f.provider),0o600);
  assert.equal(mode(path.join(f.backups,fs.readdirSync(f.backups)[0])),0o600);
});

test('verify does not report all match after a compared file changes during native readback',()=>{
  const f=fixture('verify-revision'),file=f.archive(payload(f,{keys:[{service:'fixture-plan',value:'synthetic-native'}]}));
  good(f.importFile(file,{},['--yes']));
  const result=f.verifyFile(file,{FAULT_EXPORT_EDIT:'fixture-plan'},[]);
  bad(result);assert.doesNotMatch(result.stdout,/all match/);assert.equal(read(f.config),'# independently updated during capture\n');
});
test('export detects selected user state changed during native capture',()=>{
  const f=fixture('export-user-state');put(f.provider,demo);put(f.key('fixture-plan'),'synthetic-key');put(path.join(f.user,'selection'),'demo\n');
  bad(f.exportFile(undefined,{FAULT_USER_EDIT:'fixture-plan'}));
  assert.equal(exists(path.join(f.base,'export.crm')),false);assert.equal(read(path.join(f.user,'selection')),'other\n');
});
test('export detects provider inventory growth during native capture',()=>{
  const f=fixture('export-inventory');put(f.provider,demo);put(f.key('fixture-plan'),'synthetic-key');
  bad(f.exportFile(undefined,{FAULT_ADD_PROVIDER:'fixture-plan'}));
  assert.equal(exists(path.join(f.base,'export.crm')),false);assert.equal(exists(path.join(f.repo,'providers/new.sh')),true);
});
test('model-context deletion reporting success without removing it rolls back the whole import',()=>{
  const f=fixture('context-noop');put(f.config,'# old config\n',0o640);put(path.join(f.user,'last-model-demo'),'old-model\n');put(path.join(f.user,'demo-context'),'4096');
  const file=f.archive(payload(f,{files:[...payload(f).files,encoded('user','last-model-demo','new-model\n')]}));
  bad(f.importFile(file,{FAULT_KIND:'context-noop'}));
  assert.equal(read(f.config),'# old config\n');assert.equal(mode(f.config),0o640);
  assert.equal(read(path.join(f.user,'last-model-demo')),'old-model\n');assert.equal(read(path.join(f.user,'demo-context')),'4096');
  assert.equal(exists(path.join(f.user,'selection-demo.json')),false);assert.equal(exists(f.credentialLock),false);assert.equal(exists(f.stateLock),false);
});
test('model-context deletion after-error restores known preimage and both locks retire',()=>{
  const f=fixture('context-after-error');put(f.config,'# old config\n',0o640);put(path.join(f.user,'last-model-demo'),'old-model\n');put(path.join(f.user,'demo-context'),'4096',0o640);
  const file=f.archive(payload(f,{files:[...payload(f).files,encoded('user','last-model-demo','new-model\n')]}));
  bad(f.importFile(file,{FAULT_KIND:'context-after-error'}));
  assert.equal(read(f.config),'# old config\n');assert.equal(read(path.join(f.user,'last-model-demo')),'old-model\n');
  assert.equal(read(path.join(f.user,'demo-context')),'4096');assert.equal(mode(path.join(f.user,'demo-context')),0o640);
  assert.equal(exists(f.credentialLock),false);assert.equal(exists(f.stateLock),false);
});
test('uncertain cross-file compensation retains both credential and selection recovery barriers',()=>{
  const f=fixture('dual-barrier');put(f.config,'# original\n');put(f.provider,'# original provider\n');put(path.join(f.user,'last-model-demo'),'prior-model\n');
  const file=f.archive(payload(f,{files:[...payload(f).files,encoded('user','last-model-demo','new-model\n')]}));
  bad(f.importFile(file,{FAULT_KIND:'foreign-rollback'}));
  assert.equal(read(f.config),'# unrelated new owner\n');assert.equal(read(path.join(f.user,'last-model-demo')),'prior-model\n');
  assert.equal(exists(f.credentialLock),true);assert.equal(exists(f.stateLock),true);
});
test('oversized rollback preimage is refused before changing any destination',()=>{
  const f=fixture('bounded-backup'),old=Buffer.alloc(Math.floor(codec.MAX*3/4)+48,0x61);
  put(f.config,old,0o640);
  bad(f.importFile(f.archive(payload(f))));
  assert.deepEqual(fs.readFileSync(f.config),old);assert.equal(mode(f.config),0o640);assert.equal(exists(f.provider),false);
  assert.equal(exists(f.backups),false);assert.equal(exists(f.credentialLock),false);
});
test('idempotent import keeps matching private file identities and unrelated portable entries',()=>{
  const f=fixture('idempotent'),p=payload(f,{keys:[{service:'fixture-plan',value:'synthetic-key'}]});
  put(f.portable,JSON.stringify({unrelated:'keep'}));const file=f.archive(p);good(f.importFile(file));
  const old=[f.config,f.provider,f.portable].map(name=>fs.statSync(name,{bigint:true}));
  good(f.importFile(file));good(f.verifyFile(file));
  [f.config,f.provider,f.portable].forEach((name,i)=>assert.equal(fs.statSync(name,{bigint:true}).ino,old[i].ino));
  assert.deepEqual(JSON.parse(read(f.portable)),{unrelated:'keep','fixture-plan':'synthetic-key'});
});
test('rollback package contains original file bytes, modes and native key preimages',()=>{
  const f=fixture('backup-preimages');put(f.config,'# old config\n',0o640);put(f.provider,'# prior provider\n',0o644);
  put(f.portable,JSON.stringify({'fixture-plan':'old-portable',unrelated:'keep'}));put(f.key('fixture-plan'),'old-native');
  const file=f.archive(payload(f,{keys:[{service:'fixture-plan',value:'new-native'}]}));good(f.importFile(file,{},['--yes']));
  const names=fs.readdirSync(f.backups);assert.equal(names.length,1);const packageFile=path.join(f.backups,names[0]);
  assert.equal(mode(packageFile),0o600);
  const backup=codec.open(fs.readFileSync(packageFile),password);assert.equal(backup.format,'crouter-rollback-1');
  const old=new Map(backup.files.map(item=>[item.file,item]));
  for(const [name,value,permissions] of [[f.config,'# old config\n',0o640],[f.provider,'# prior provider\n',0o644],[f.portable,JSON.stringify({'fixture-plan':'old-portable',unrelated:'keep'}),0o600]]){
    assert.equal(Buffer.from(old.get(name).data,'base64').toString(),value);assert.equal(old.get(name).mode,permissions);
  }
  assert.deepEqual(backup.keys,[{service:'fixture-plan',value:'old-native'}]);assert.equal(read(f.key('fixture-plan')),'new-native');
  assert.deepEqual(JSON.parse(read(f.portable)),{unrelated:'keep'});
});
test('portable internal forget verifies publication rather than silently succeeding on rename no-op',()=>{
  const f=fixture('forget-noop');put(f.portable,JSON.stringify({'fixture-plan':'old',unrelated:'keep'}));
  bad(f.run(['migrate','_forget','fixture-plan'],{FAULT_KIND:'portable-noop'},''));
  assert.deepEqual(JSON.parse(read(f.portable)),{'fixture-plan':'old',unrelated:'keep'});assert.equal(exists(f.credentialLock),false);
});

test('backup removed after initial readback invalidates publication and triggers exact rollback',()=>{
  const f=fixture('backup-removed-late');put(f.config,'# original\n',0o640);put(f.provider,'# original provider\n',0o644);
  const result=f.importFile(f.archive(payload(f)),{FAULT_KIND:'backup-disappears'});
  bad(result);assert.doesNotMatch(result.stdout,/Imported\./);assert.match(result.stderr,/backup missing or changed/);
  assert.equal(read(f.config),'# original\n');assert.equal(read(f.provider),'# original provider\n');
  assert.equal(mode(f.config),0o640);assert.equal(mode(f.provider),0o644);assert.equal(exists(f.credentialLock),false);
});

for(const command of ['export','verify'])test('read-only migration cancellation retires the capture lock: '+command,async()=>{
  const f=fixture('cancel-'+command),file=path.join(f.base,'cancel.crm');
  if(command==='export'){
    fs.mkdirSync(f.state,{mode:0o700});put(f.provider,demo);put(f.key('fixture-plan'),'synthetic-key');
  }else good(f.importFile(f.archive(payload(f,{keys:[{service:'fixture-plan',value:'synthetic-key'}]}),file),{},['--yes']));
  const child=cp.spawn(shell,[f.entry,'migrate',command,file,'--password-stdin'],{env:{...f.env,FAULT_READ_BLOCK:'fixture-plan'},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(status,signal)=>resolve({status,signal,stdout,stderr}));});
  child.stdin.end(password+'\n');
  try{
    const marker=path.join(f.base,'read-blocked'),deadline=Date.now()+10000;
    while(!exists(marker)&&child.exitCode===null&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(exists(marker),true,'native capture never reached synthetic wait');
    assert.equal(exists(f.credentialLock),true,'capture did not hold cooperative credential lock');
    child.kill('SIGHUP');
    const result=await done;bad(result);
    assert.equal(exists(f.credentialLock),false,'cancelled read left stale writer barrier');
    if(command==='export')assert.equal(exists(file),false);
    else assert.doesNotMatch(result.stdout,/all match/);
  }finally{
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await done;}
  }
});
