'use strict';
// Actual dispatcher, isolated checkout, fake Keychain/expect and no provider network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root = process.argv[2] || path.resolve(__dirname, '..');
const shell = process.env.TEST_SHELL || 'sh';
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-credential-management-'));
const text = (file, value, mode = 0o600) => fs.writeFileSync(file, value, {mode});
const read = file => fs.readFileSync(file, 'utf8');
const exists = file => fs.existsSync(file);
const mode = file => fs.statSync(file).mode & 0o777;
const fake = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const [action,...args]=process.argv.slice(2); const service=args[args.indexOf('-s')+1];
if(!service||!/^[-A-Za-z0-9_.:@+]+$/.test(service))process.exit(99);
const file=path.join(process.env.KEYCHAIN_DIR,service), log=path.join(process.env.KEYCHAIN_DIR,'.calls');
fs.appendFileSync(log,action+' '+service+' '+(args.includes('-w')?'secret':'meta')+'\\n');
if(action==='find-generic-password'){
 if(process.env.DENY_SERVICE===service||(process.env.DENY_AFTER_WRITE==='1'&&process.env.FAULT_SERVICE===service&&fs.existsSync(path.join(process.env.KEYCHAIN_DIR,'.fault-once'))))process.exit(51);
 if(!fs.existsSync(file))process.exit(44);
 if(args.includes('-w'))process.stdout.write(fs.readFileSync(file));
}else if(action==='add-generic-password'){
 if(args[args.indexOf('-w')+1])process.exit(98); // secret in argv is forbidden
 const secret=fs.readFileSync(0,'utf8').replace(/\\n$/,'');
 if(process.env.DELAY_WRITE)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(process.env.DELAY_WRITE));
 const once=path.join(process.env.KEYCHAIN_DIR,'.fault-once');
 const fault=process.env.FAULT_SERVICE===service&&!fs.existsSync(once);
 if(fault)fs.writeFileSync(once,'');
 if(fault&&process.env.NATIVE_FAULT==='wrong')fs.writeFileSync(file,'fixture-wrong');
 else if(fault&&process.env.NATIVE_FAULT==='reject')process.exit(95);
 else fs.writeFileSync(file,secret);
 if(fault&&process.env.NATIVE_FAULT==='write-then-fail')process.exit(95);
}else if(action==='delete-generic-password'){
 if(!fs.existsSync(file))process.exit(44);
 const once=path.join(process.env.KEYCHAIN_DIR,'.fault-once');
 const fault=process.env.FAULT_SERVICE===service&&!fs.existsSync(once);
 if(fault)fs.writeFileSync(once,'');
 if(fault&&process.env.NATIVE_FAULT==='noop-delete')process.exit(0);
 fs.unlinkSync(file);
 if(fault&&process.env.NATIVE_FAULT==='delete-then-fail')process.exit(95);
}else process.exit(99);
`;
const fakeExpect = `#!/usr/bin/env node
const cp=require('node:child_process');
const e=process.env;
// Emulates only the two password prompts over a pipe; refuses argv transport.
const result=cp.spawnSync('security',['add-generic-password','-U','-a',e.CR_KEYCHAIN_ACCOUNT,'-s',e.CR_KEYCHAIN_SERVICE,'-w'],{input:e.CR_KEYCHAIN_SECRET+'\\n',stdio:['pipe','ignore','ignore']});
process.exit(result.status===null?99:result.status);
`;
const fault = `const fs=require('node:fs'); const old=fs.renameSync;
fs.renameSync=function(a,b){if(process.env.FAIL_REGISTRY_RENAME&&String(b).endsWith('/demo.tsv')&&!fs.existsSync(process.env.FAULT_MARKER)){fs.writeFileSync(process.env.FAULT_MARKER,'');if(process.env.FAIL_REGISTRY_RENAME==='after')old.apply(this,arguments);throw Object.assign(new Error('fixture rename failure'),{code:'EIO'});}return old.apply(this,arguments);};`;
const providers = {
 demo: `PROVIDER_NAME='demo'\nBASE_URL='https://plan.invalid'\nMODEL='model'\nAUTH_MODE='surfaces'\nPLAN_URL='https://plan.invalid'\nPLAN_KEYS='plan-primary'\nAPI_URL='https://api.invalid'\nAPI_KEYS='api-primary'\n`,
 other: `PROVIDER_NAME='other'\nBASE_URL='https://other.invalid'\nMODEL='model'\nAUTH_MODE='keychain'\nAUTH_REFERENCE='other-key'\n`,
 legacy: `PROVIDER_NAME='legacy'\nBASE_URL='https://legacy-api.invalid'\nMODEL='model'\nAUTH_MODE='keypool'\nAUTH_KEYS='legacy-api'\nPLUS_URL='https://legacy-plan.invalid'\nPLUS_KEYS='legacy-plan'\n`,
 envonly: `PROVIDER_NAME='envonly'\nBASE_URL='https://env.invalid'\nMODEL='model'\nAUTH_MODE='env'\nAUTH_REFERENCE='ENV_ONLY'\n`,
};
function setup(name) {
 const base=path.join(fixtureRoot,name);fs.mkdirSync(base,{mode:0o700});
 const repo=path.join(base,'repo'), bin=path.join(base,'bin'), kc=path.join(base,'kc'), state=path.join(base,'state'), home=path.join(base,'home'), tmp=path.join(base,'tmp');
 for(const d of [repo,bin,kc,state,home,tmp])fs.mkdirSync(d,{mode:0o700});
 fs.mkdirSync(path.join(repo,'bin'));fs.mkdirSync(path.join(repo,'providers'));fs.cpSync(path.join(root,'lib'),path.join(repo,'lib'),{recursive:true});
 fs.cpSync(path.join(root,'bin','crouter'),path.join(repo,'bin','crouter'));fs.cpSync(path.join(root,'bin','gateway'),path.join(repo,'bin','gateway'));fs.cpSync(path.join(root,'bin','keypool-proxy'),path.join(repo,'bin','keypool-proxy'));
 text(path.join(repo,'VERSION'),'fixture\n');
 for(const [provider,source] of Object.entries(providers))text(path.join(repo,'providers',provider+'.sh'),source);
 fs.cpSync(path.join(root,'providers','z-ai.sh'),path.join(repo,'providers','z-ai.sh'));
 text(path.join(bin,'security'),fake,0o700);text(path.join(bin,'expect'),fakeExpect,0o700);
 text(path.join(bin,'claude'),'#!/bin/sh\nexit 0\n',0o700);text(path.join(bin,'curl'),'#!/bin/sh\nexit 98\n',0o700);
 // Both the legacy shell rename and the new Node transaction rename fault at the same destination.
 const mv=cp.execFileSync('sh',['-c','command -v mv'],{encoding:'utf8'}).trim();
 text(path.join(bin,'mv'),`#!/bin/sh\nfor arg do dest=$arg; done\ncase $dest in */demo.tsv) if [ "\${FAIL_REGISTRY_RENAME:-0}" != 0 ] && [ ! -e "$FAULT_MARKER" ]; then : > "$FAULT_MARKER"; if [ "$FAIL_REGISTRY_RENAME" = after ]; then '${mv}' "$@"; fi; exit 98; fi;; esac\nexec '${mv}' "$@"\n`,0o700);
 const preload=path.join(base,'fault.js');text(preload,fault);
 const env={PATH:bin+path.delimiter+path.dirname(process.execPath)+path.delimiter+'/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,USER:'fixture',LOGNAME:'fixture',NODE_BIN:process.execPath,CLAUDE_BIN:path.join(bin,'claude'),STATE_DIR:state,XDG_STATE_HOME:path.join(home,'.state'),XDG_CONFIG_HOME:path.join(home,'.config'),XDG_CACHE_HOME:path.join(home,'.cache'),TMPDIR:tmp,KEYCHAIN_DIR:kc,FAULT_MARKER:path.join(base,'rename-once'),NODE_OPTIONS:'--require='+preload};
 const entry=path.join(repo,'bin','crouter');
 const run=(args,input='',extra={})=>{const r=cp.spawnSync(shell,[entry,...args],{input,env:{...env,...extra},encoding:'utf8',timeout:20000});if(r.error)throw r.error;return r;};
 const launch=(args,input='',extra={})=>new Promise((resolve,reject)=>{const p=cp.spawn(shell,[entry,...args],{env:{...env,...extra},stdio:['pipe','pipe','pipe']});let stdout='',stderr='';p.stdout.on('data',x=>stdout+=x);p.stderr.on('data',x=>stderr+=x);p.once('error',reject);p.once('close',status=>resolve({status,stdout,stderr}));p.stdin.end(input);});
 const registry=path.join(state,'keypools','demo.tsv'), portable=path.join(repo,'.state','migration-credentials.json');
 function reg(value){fs.mkdirSync(path.dirname(registry),{recursive:true,mode:0o700});text(registry,value);}
 function port(value){fs.mkdirSync(path.dirname(portable),{recursive:true,mode:0o700});text(portable,JSON.stringify(value));}
 const key=service=>path.join(kc,service);
 return {base,repo,kc,state,key,registry,portable,reg,port,run,launch,env,entry};
}
const ok = r => assert.equal(r.status,0,(r.stderr||r.stdout).trim());
const bad = r => assert.notEqual(r.status,0,'unexpected success');
const add=(surface,name)=>['add','demo','--surface',surface,...(name?['--name',name]:[]),'--stdin'];
const remove=(surface,name)=>['remove','demo','--surface',surface,'--name',name,'-y'];
let passed=0,failed=0;
async function check(name,fn){if(process.env.CASE&&process.env.CASE!==name)return;try{await fn(setup(name));console.log('ok credential management - '+name);passed++;}catch(error){console.log('not ok credential management - '+name+': '+error.message);failed++;}}
(async()=>{
 await check('official-single-quotes',f=>{ok(f.run(['add','z-ai','--surface','plan','--stdin'],'fixture-plan\n'));ok(f.run(['add','z-ai','--surface','api','--stdin'],'fixture-api\n'));assert.equal(read(f.key('z-ai-coding-plan')),'fixture-plan');assert.equal(read(f.key('z-ai-api-key')),'fixture-api');});
 await check('dynamic-declared-slot',f=>{const p=path.join(f.repo,'providers','demo.sh');text(p,read(p)+"PLAN_KEYS=\"${DEMO_SLOT:-actual-slot}\"\n");ok(f.run(add('plan'),'fixture-key\n'));assert.equal(read(f.key('actual-slot')),'fixture-key');assert.equal(exists(f.registry),false);});
 await check('legacy-public-alias',f=>{ok(f.run(['add','legacy','--surface','plan','--stdin'],'fixture-plan\n'));ok(f.run(['add','legacy','--surface','api','--stdin'],'fixture-api\n'));assert.equal(read(f.key('legacy-plan')),'fixture-plan');assert.equal(read(f.key('legacy-api')),'fixture-api');ok(f.run(['add','legacy','--surface','plan','--name','another-plan','--stdin'],'another\n'));ok(f.run(['remove','legacy','--surface','plan','--name','another-plan','-y']));assert.equal(exists(f.key('another-plan')),false);});
 await check('cross-surface-binding',f=>{text(f.key('plan-primary'),'old');bad(f.run(add('api','plan-primary'),'wrong\n'));assert.equal(read(f.key('plan-primary')),'old');assert.equal(exists(f.registry),false);});
 await check('cross-provider-reserved',f=>{bad(f.run(add('plan','other-key'),'wrong\n'));assert.equal(exists(f.key('other-key')),false);});
 await check('foreign-existing-key',f=>{text(f.key('external-service'),'foreign');bad(f.run(add('plan','external-service'),'wrong\n'));assert.equal(read(f.key('external-service')),'foreign');assert.equal(exists(f.registry),false);});
 await check('concurrent-auto-name',async f=>{const p=path.join(f.repo,'providers','demo.sh');text(p,read(p).replace(/'/g,'\"'));const result=await Promise.all([f.launch(add('plan'),'first\n',{DELAY_WRITE:'500'}),f.launch(add('plan'),'second\n',{DELAY_WRITE:'500'})]);result.forEach(ok);assert.deepEqual(new Set([read(f.key('plan-primary')),read(f.key('demo-plan-2'))]),new Set(['first','second']));assert.equal(read(f.registry),'plan\tdemo-plan-2\n');assert.equal(mode(f.registry),0o600);});
 await check('invalid-registry-parent',f=>{text(path.dirname(f.registry),'blocked');bad(f.run(add('plan','new-key'),'wrong\n'));assert.equal(exists(f.key('new-key')),false);assert.equal(read(path.dirname(f.registry)),'blocked');});
 await check('symlinked-registry',f=>{const out=path.join(f.base,'outside.tsv');text(out,'plan\told-key\n');fs.mkdirSync(path.dirname(f.registry),{mode:0o700});fs.symlinkSync(out,f.registry);bad(f.run(add('plan','new-key'),'wrong\n'));assert.equal(read(out),'plan\told-key\n');assert.equal(exists(f.key('new-key')),false);});
 await check('unterminated-final-row',f=>{f.reg('plan\texisting');text(f.key('existing'),'known');const r=f.run(['list','keys','demo']);ok(r);assert.match(r.stdout,/existing\s+in Keychain/);});
 await check('same-registry-key-two-surfaces',f=>{f.reg('plan\tshared\napi\tshared\n');text(f.key('shared'),'known');bad(f.run(['demo','--plan']));});
 await check('wrong-native-readback',f=>{text(f.key('plan-primary'),'old');bad(f.run(add('plan','plan-primary'),'new\n',{FAULT_SERVICE:'plan-primary',NATIVE_FAULT:'wrong'}));assert.equal(read(f.key('plan-primary')),'old');});
 await check('write-then-fail',f=>{text(f.key('plan-primary'),'old');bad(f.run(add('plan','plan-primary'),'new\n',{FAULT_SERVICE:'plan-primary',NATIVE_FAULT:'write-then-fail'}));assert.equal(read(f.key('plan-primary')),'old');});
 await check('remove-registry-commit-failure',f=>{f.reg('plan\told-key\n');text(f.key('old-key'),'old');bad(f.run(remove('plan','old-key'),'',{FAIL_REGISTRY_RENAME:'1'}));assert.equal(read(f.key('old-key')),'old');assert.equal(read(f.registry),'plan\told-key\n');});
 await check('remove-native-noop',f=>{f.reg('plan\told-key\n');text(f.key('old-key'),'old');bad(f.run(remove('plan','old-key'),'',{FAULT_SERVICE:'old-key',NATIVE_FAULT:'noop-delete'}));assert.equal(read(f.key('old-key')),'old');assert.equal(read(f.registry),'plan\told-key\n');});
 await check('remove-then-fail',f=>{f.reg('plan\told-key\n');text(f.key('old-key'),'old');bad(f.run(remove('plan','old-key'),'',{FAULT_SERVICE:'old-key',NATIVE_FAULT:'delete-then-fail'}));assert.equal(read(f.key('old-key')),'old');assert.equal(read(f.registry),'plan\told-key\n');});
 await check('portable-invalid-before-native',f=>{fs.mkdirSync(path.dirname(f.portable),{mode:0o700});text(f.portable,'not json');bad(f.run(add('plan','plan-primary'),'new\n'));assert.equal(exists(f.key('plan-primary')),false);assert.equal(read(f.portable),'not json');});
 await check('stdin-final-line-no-newline',f=>{ok(f.run(add('plan','plan-primary'),'fixture-key'));assert.equal(read(f.key('plan-primary')),'fixture-key');});
 await check('stdin-multiline-rejected',f=>{bad(f.run(add('plan','plan-primary'),'first\nsecond\n'));assert.equal(exists(f.key('plan-primary')),false);});
 await check('env-only-no-keychain-binding',f=>{bad(f.run(['add','envonly','--stdin'],'unused\n'));assert.equal(exists(f.key('ENV_ONLY')),false);});
 await check('denied-plan-does-not-become-api',f=>{text(f.key('api-primary'),'fixture-api');const r=f.run(['all','--check'],'',{DENY_SERVICE:'plan-primary'});bad(r);assert.doesNotMatch(r.stdout,/demo\//);});
 await check('pool-whitespace-not-split',f=>{text(f.key('plan-primary'),'first second');const r=f.run(['all','--check']);bad(r);assert.doesNotMatch(r.stdout,/demo\//);});
 await check('portable-corrupt-not-native-fallback',f=>{fs.mkdirSync(path.dirname(f.portable),{mode:0o700});text(f.portable,'not json');text(f.key('plan-primary'),'native');bad(f.run(['all','--check']));});
 await check('denied-presence-not-missing',f=>{text(f.key('api-primary'),'available');const r=f.run(['doctor','demo'],'',{DENY_SERVICE:'plan-primary'});bad(r);assert.match(r.stdout,/auth:UNAVAILABLE/);const listed=f.run(['list','keys','demo'],'',{DENY_SERVICE:'plan-primary'});ok(listed);assert.match(listed.stdout,/plan-primary\s+UNAVAILABLE/);});
 await check('unicode-whitespace-not-split',f=>{const p=path.join(f.repo,'providers','demo.sh');text(p,read(p)+"PLAN_KEY_ENV='DEMO_PLAN_KEY'\n");bad(f.run(['all','--check'],'',{DEMO_PLAN_KEY:'first\u00a0second'}));});
 await check('empty-portable-is-corrupt',f=>{f.port({'plan-primary':''});text(f.key('plan-primary'),'native');bad(f.run(['all','--check']));});
 await check('concurrent-cross-surface-name',async f=>{const result=await Promise.all([f.launch(add('plan','shared-name'),'first\n',{DELAY_WRITE:'350'}),f.launch(add('api','shared-name'),'second\n',{DELAY_WRITE:'350'})]);assert.equal(result.filter(r=>r.status===0).length,1);assert.match(read(f.registry),/^(?:plan|api)\tshared-name\n$/);assert.ok(['first','second'].includes(read(f.key('shared-name'))));});
 await check('interrupted-lock-blocks-mutation',f=>{const lock=path.join(f.repo,'.state','.credential-write.lock');fs.mkdirSync(path.dirname(lock),{mode:0o700});const old=JSON.stringify({pid:2147483647,token:'dead-fixture'});text(lock,old);bad(f.run(add('plan','plan-primary'),'new\n'));assert.equal(exists(f.key('plan-primary')),false);assert.equal(read(lock),old);});
 await check('declaration-changed-before-input',async f=>{const file=path.join(f.repo,'providers','demo.sh'),mark=path.join(f.base,'provider-loaded');text(file,read(file).replace(/'/g,'"')+`\nprintf loaded > '${mark}'\n`);
  const proc=cp.spawn(shell,[f.entry,...add('plan')],{env:f.env,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';proc.stdout.on('data',x=>stdout+=x);proc.stderr.on('data',x=>stderr+=x);const done=new Promise((resolve,reject)=>{proc.once('error',reject);proc.once('close',status=>resolve({status,stdout,stderr}));});
  try{const deadline=Date.now()+5000;while(!exists(mark)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert.ok(exists(mark),'provider was not evaluated');text(file,read(file).replace('plan-primary','new-plan-primary'));proc.stdin.end('new\n');bad(await done);assert.equal(exists(f.key('plan-primary')),false);assert.equal(exists(f.key('new-plan-primary')),false);}finally{if(proc.exitCode===null&&proc.signalCode===null){proc.kill('SIGTERM');await done;}}
 });
 await check('interrupted-native-rollback-blocks-writes',f=>{text(f.key('plan-primary'),'old');const r=f.run(add('plan','plan-primary'),'new\n',{FAULT_SERVICE:'plan-primary',NATIVE_FAULT:'write-then-fail',DENY_AFTER_WRITE:'1'});bad(r);const lock=path.join(f.repo,'.state','.credential-write.lock');assert.ok(exists(lock),'unverified compensation was not preserved as a recovery barrier');const locked=f.run(add('api','api-primary'),'other\n');bad(locked);assert.equal(exists(f.key('api-primary')),false);});
 await check('wizard-invalid-surface',f=>{const p=path.join(f.repo,'providers','demo.sh');text(p,read(p).replace(/'/g,'"'));bad(f.run(['add','--all','--stdin'],'demo\nwrong-surface\nnew\n'));assert.equal(exists(f.key('plan-primary')),false);assert.equal(exists(f.key('api-primary')),false);});
 await check('interactive-failure-status',f=>{text(f.key('api-primary'),'available');const r=f.run(['add','--all','--stdin'],'demo\n1\nnew\n',{FAULT_SERVICE:'plan-primary',NATIVE_FAULT:'reject'});bad(r);assert.equal(exists(f.key('plan-primary')),false);});
 await check('add-registry-commit-failure',f=>{bad(f.run(add('plan','fresh-key'),'new\n',{FAIL_REGISTRY_RENAME:'1'}));assert.equal(exists(f.key('fresh-key')),false);assert.equal(exists(f.registry),false);});
 await check('post-rename-error-compensates',f=>{f.reg('plan\told-key\n');text(f.key('old-key'),'old');bad(f.run(remove('plan','old-key'),'',{FAIL_REGISTRY_RENAME:'after'}));assert.equal(read(f.key('old-key')),'old');assert.equal(read(f.registry),'plan\told-key\n');});
 if(cp.spawnSync('python3',['--version'],{stdio:'ignore'}).status===0){
  for(const action of ['accept','cancel'])await check('tty-'+action,f=>{const r=cp.spawnSync('python3',[path.join(__dirname,'key-prompt-tty.py'),f.entry,shell,action],{env:f.env,encoding:'utf8',timeout:20000});ok(r);if(action==='accept')assert.equal(read(f.key('plan-primary')),'fixture-hidden-key');else assert.equal(exists(f.key('plan-primary')),false);});
 }else console.log('SKIP key PTY: python3 unavailable');
 await check('portable-prototype-name',f=>{f.reg('plan\tconstructor\n');f.port({constructor:'portable-old','unrelated':'untouched'});ok(f.run(add('plan','constructor'),'native-new\n'));assert.equal(read(f.key('constructor')),'native-new');assert.deepEqual(JSON.parse(read(f.portable)),{unrelated:'untouched'});});
 await check('portable-rotate-remove',f=>{f.port({'plan-primary':'portable-old','unrelated':'untouched'});ok(f.run(add('plan','plan-primary'),'native-new\n'));assert.deepEqual(JSON.parse(read(f.portable)),{unrelated:'untouched'});assert.equal(read(f.key('plan-primary')),'native-new');ok(f.run(remove('plan','plan-primary')));assert.equal(exists(f.key('plan-primary')),false);assert.deepEqual(JSON.parse(read(f.portable)),{unrelated:'untouched'});});
 console.log(`${passed} passed, ${failed} failed`);if(failed)process.exitCode=1;
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>fs.rmSync(fixtureRoot,{recursive:true,force:true}));
