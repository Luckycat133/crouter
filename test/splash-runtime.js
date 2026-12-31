'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const {spawn, spawnSync, execFileSync} = require('node:child_process');
const root = path.resolve(__dirname,'..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-splash-')));
const fixture = path.join(tmp,'repo with spaces'); const runtime = path.join(tmp,'models with spaces');
const helper = path.join(root,'lib/splash-runtime.js'); const shell = process.env.TEST_SHELL || 'sh';
const q = s => "'"+s.replaceAll("'", "'\\''")+"'";
const cleanupPids = new Map();let nativeLogFile;
function birth(pid){try{const s=execFileSync('ps',['-p',String(pid),'-o','stat=','-o','lstart='],{encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim(),m=/^(\S+)\s+(.+)$/.exec(s);return m&&!m[1].startsWith('Z')?m[2].trim():null;}catch{return null;}}
const track=pid=>cleanupPids.set(pid,birth(pid));
async function until(check,description,ms=5000){const end=Date.now()+ms;while(Date.now()<end){if(check())return;await new Promise(r=>setTimeout(r,20));}throw Error(description);}
const nativeId = model => model.includes('/') ? model : 'splash/'+model;
const port = () => new Promise(resolve => { const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));}); });
const run = (cmd,args,env={}) => new Promise((resolve,reject)=>{const p=spawn(cmd,args,{env:{PATH:process.env.PATH,HOME:path.join(tmp,'home'),XDG_STATE_HOME:path.join(tmp,'state'),...env},stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('close',(code,signal)=>resolve({code,signal,out,err}));});
const get = url => new Promise((resolve,reject)=>{http.get(url,res=>{let s='';res.on('data',c=>s+=c);res.on('end',()=>resolve(JSON.parse(s)));}).on('error',reject);});
let checks=0;const ok=label=>{checks++;console.log('ok splash '+label);};
(async()=>{
 fs.mkdirSync(runtime,{recursive:true});fs.mkdirSync(path.join(tmp,'home'));
 for(const name of ['inkling','qwen36','qwen38','qwen38-huihui','qwen4','draft','other'])fs.mkdirSync(path.join(runtime,name));
 const unboundModel=path.join(runtime,'Inkling-Unbound-Q4_K_M.gguf'),unboundProjector=path.join(runtime,'mmproj-Inkling-Q8_0.gguf'),otherModel=path.join(runtime,'other.gguf'),otherProjector=path.join(runtime,'other-mmproj.gguf');
 for(const file of [unboundModel,unboundProjector,otherModel,otherProjector])fs.writeFileSync(file,'GGUF fixture');
 const native=path.join(tmp,'fake-native.js');const nativeLog=path.join(tmp,'native-log');nativeLogFile=nativeLog;const assembled=path.join(tmp,'.resolved','a'.repeat(64)),hideVision=path.join(tmp,'hide-vision');
 const delayNative=path.join(tmp,'delay-native'),nativeReady=path.join(tmp,'native-ready'),nativeAllow=path.join(tmp,'native-allow');
 fs.writeFileSync(native,`const fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();const a=process.argv.slice(2);const arg=k=>a[a.indexOf(k)+1];const loaded=arg('--model'),model=a.includes('--announce-served-name')?arg('--served-model-name'):loaded,target=arg('--model-dir'),port=Number(arg('--port'));if(!loaded.includes('/')){console.error('Splash --model requires owner/repo');process.exit(2)}if(a.includes('--mmproj')){const mmproj=arg('--mmproj'),assembled=a[a.indexOf('server.server')+1];fs.mkdirSync(assembled+'/vision',{recursive:true});fs.writeFileSync(assembled+'/model.json',JSON.stringify({model:target,target_format:'gguf',vision_format:'gguf',files:{'vision/mmproj.gguf':{path:mmproj}}}));try{fs.unlinkSync(assembled+'/vision/mmproj.gguf')}catch(e){if(e.code!=='ENOENT')throw e}fs.symlinkSync(mmproj,assembled+'/vision/mmproj.gguf');}fs.appendFileSync(${JSON.stringify(nativeLog)},JSON.stringify({pid:process.pid,stamp,args:a})+'\\n');const id='fixture-'+process.pid;const srv=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{id,pid:process.pid,model:loaded},maximum_context_tokens:fs.existsSync(${JSON.stringify(delayNative)})?262144:(model.includes('qwen4')?1048576:(model.includes('inkling')?786432:131072)),vision:!fs.existsSync(${JSON.stringify(hideVision)}),memory_plan:{model:{model_name:target}}}));if(req.url==='/v1/models')return res.end(JSON.stringify({data:[...new Set([model,loaded])].map(id=>({id}))}));if(req.url==='/ready')return res.end('{}');if(req.url==='/v1/messages'){let s='';req.on('data',x=>s+=x);return req.on('end',()=>{let b=JSON.parse(s);if(b.model!==model&&b.model!==loaded){res.statusCode=400;return res.end('{}')}res.end(JSON.stringify({id:'test',type:'message',model,role:'assistant',content:[{type:'text',text:'OK'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}}));});}res.statusCode=404;res.end('{}');});const boot=()=>{if(fs.existsSync(${JSON.stringify(delayNative)})&&!fs.existsSync(${JSON.stringify(nativeAllow)})){setTimeout(boot,20);return;}if(fs.existsSync(${JSON.stringify(delayNative)}))fs.writeFileSync(${JSON.stringify(nativeReady)},String(Date.now()));srv.listen(port,'127.0.0.1');};boot();`);
 const binary=path.join(tmp,'fake-splash');fs.writeFileSync(binary,`#!/bin/sh\n[ "$1" = serve ] || exit 2\nshift\nexec ${q(process.execPath)} ${q(native)} -m server.server ${q(assembled)} "$@"\n`,{mode:0o755});
 const ports=new Set();while(ports.size<6)ports.add(await port());const [p1,p2,p3,p4,p5,p6]=ports;const state=path.join(tmp,'registry');
 const args=(kind,p,bin=binary)=>['acquire',kind,state,kind==='inkling'?'inkling-2-mini':'hauhau/qwen3.6-35b-a3b',path.join(runtime,kind),path.join(runtime,'draft'),String(p),kind==='inkling'?'1010000':'262144',String(process.pid),bin,'3'];
 const a=await run(process.execPath,[helper,...args('inkling',p1)]);assert.equal(a.code,0,a.err);const lease1=JSON.parse(a.out);assert.equal(lease1.context,786432);const s1=await get(lease1.url+'/status');track(s1.instance.pid);ok('native identity and automatic context');
 const acquired=await Promise.all([run(process.execPath,[helper,...args('inkling',p1)]),run(process.execPath,[helper,...args('inkling',p1)])]);for(const r of acquired)assert.equal(r.code,0,r.err);
 assert.equal(fs.readFileSync(nativeLog,'utf8').trim().split('\n').length,1);ok('serialized concurrent acquisition reuses one server');
 for(const lease of [lease1,...acquired.map(x=>JSON.parse(x.out))].slice(0,2)){const r=await run(process.execPath,[helper,'release','inkling',state,lease.lease]);assert.equal(r.code,0,r.err);assert.equal((await get(lease1.url+'/status')).instance.pid,s1.instance.pid);}
 const last=JSON.parse(acquired[1].out);assert.equal((await run(process.execPath,[helper,'release','inkling',state,last.lease])).code,0);await assert.rejects(get(lease1.url+'/status'));cleanupPids.delete(s1.instance.pid);ok('last lease alone stops managed server');
 const legacy=path.join(state,'inkling/lock');fs.mkdirSync(legacy);const old=new Date(Date.now()-20000);fs.utimesSync(legacy,old,old);
 const recovered=await run(process.execPath,[helper,...args('inkling',p1)]);assert.equal(recovered.code,0,recovered.err);const lr=JSON.parse(recovered.out);const sr=await get(lr.url+'/status');track(sr.instance.pid);
 assert.equal((await run(process.execPath,[helper,'release','inkling',state,'unknown-token'])).code,0);assert.equal((await get(lr.url+'/status')).instance.pid,sr.instance.pid);
 assert.equal((await run(process.execPath,[helper,'release','inkling',state,lr.lease])).code,0);cleanupPids.delete(sr.instance.pid);ok('legacy ownerless lock recovery and exact release token');
 fs.mkdirSync(legacy);const waiting=spawn(process.execPath,[helper,...args('inkling',p1)],{env:{PATH:process.env.PATH,HOME:path.join(tmp,'home')},stdio:['ignore','pipe','pipe']});const waitDone=new Promise(r=>waiting.on('close',r));await until(()=>fs.readdirSync(path.dirname(legacy)).some(name=>name.startsWith('.lock-')),'fresh lock fixture never entered wait');assert.equal(fs.existsSync(legacy),true);waiting.kill('SIGTERM');const cancelled=await waitDone;assert.notEqual(cancelled,0);fs.rmSync(legacy,{recursive:true});ok('fresh ownerless lock has grace and cancellable wait');
 for(const mode of ['ownerless','dead-owner']) {
  fs.mkdirSync(legacy);if(mode==='dead-owner')fs.writeFileSync(path.join(legacy,'owner'),JSON.stringify({pid:2147483647,stamp:'dead',token:'old'}));fs.utimesSync(legacy,old,old);
  const logBefore=fs.readFileSync(nativeLog,'utf8').trim().split('\n').length;
  const rs=await Promise.all(Array.from({length:4},()=>run(process.execPath,[helper,...args('inkling',p1)])));
  for(const r of rs)assert.equal(r.code,0,r.err);
  const sharedPid=(await get('http://127.0.0.1:'+p1+'/status')).instance.pid;track(sharedPid);
  assert.equal(fs.readFileSync(nativeLog,'utf8').trim().split('\n').length,logBefore+1);
  for(const r of rs){const released=await run(process.execPath,[helper,'release','inkling',state,JSON.parse(r.out).lease]);assert.equal(released.code,0,released.err);}
  cleanupPids.delete(sharedPid);
 }
 ok('concurrent stale-owner and ownerless recovery publishes one runtime');
 fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'owner'),JSON.stringify({pid:2147483647,stamp:'dead',token:'old'}));fs.writeFileSync(path.join(legacy,'reclaim'),JSON.stringify({pid:2147483647,stamp:'dead',token:'interrupted'}));
 const interrupted=await run(process.execPath,[helper,...args('inkling',p1)]);assert.notEqual(interrupted.code,0);assert.match(interrupted.err,/interrupted Splash lock recovery at/);fs.rmSync(legacy,{recursive:true});ok('interrupted reclaimer fails closed with its state path');
 const fault=path.join(tmp,'same-generation-einval.cjs');fs.writeFileSync(fault,`const fs=require('node:fs'),open=fs.openSync;fs.openSync=function(p,...args){if(String(p).endsWith('/lock/reclaim')){const e=new Error('fixture same-generation EINVAL');e.code='EINVAL';throw e;}return open.call(this,p,...args);};`);
 fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'owner'),JSON.stringify({pid:2147483647,stamp:'dead',token:'unchanged-generation'}));const sameGeneration=fs.statSync(legacy);
 const invalidOpen=await run(process.execPath,[helper,...args('inkling',p1)],{NODE_OPTIONS:'--require='+fault});assert.notEqual(invalidOpen.code,0);assert.match(invalidOpen.err,/fixture same-generation EINVAL/);assert.equal(fs.statSync(legacy).ino,sameGeneration.ino);assert.equal(JSON.parse(fs.readFileSync(path.join(legacy,'owner'))).token,'unchanged-generation');fs.rmSync(legacy,{recursive:true});ok('same-generation EINVAL is reported without deleting the lock');
 const conflict=http.createServer((req,res)=>res.end('{}'));await new Promise(r=>conflict.listen(p1,'127.0.0.1',r));const refused=await run(process.execPath,[helper,...args('inkling',p1)]);assert.notEqual(refused.code,0);assert.match(refused.err,/unmanaged listener/);assert.equal(conflict.listening,true);await new Promise(r=>conflict.close(r));ok('unmanaged occupied listener is not replaced');
 const b=await run(process.execPath,[helper,...args('qwen36',p2)]);assert.equal(b.code,0,b.err);const lq=JSON.parse(b.out);const sq=await get(lq.url+'/status');track(sq.instance.pid);const file=path.join(state,'qwen36/server.json'),saved=JSON.parse(fs.readFileSync(file));saved.instance='tampered';fs.writeFileSync(file,JSON.stringify(saved));const noKill=await run(process.execPath,[helper,'release','qwen36',state,lq.lease]);assert.notEqual(noKill.code,0);assert.equal((await get(lq.url+'/status')).instance.pid,sq.instance.pid);saved.instance=sq.instance.id;fs.writeFileSync(file,JSON.stringify(saved));assert.equal((await run(process.execPath,[helper,'release','qwen36',state,lq.lease])).code,0);cleanupPids.delete(sq.instance.pid);ok('changed instance identity is never signalled');
 // Existing native sessions keep their old API identity until their last
 // lease exits. A name migration cannot steal or rewrite that live runtime.
 for(const [kind,oldId,newId,p] of [['inkling','local/inkling2-mini-nvfp4','inkling-2-mini',p1],['qwen36','local/qwen36-vision','hauhau/qwen3.6-35b-a3b',p2]]){
  const oldArgs=args(kind,p);oldArgs[3]=oldId;
  const r=await run(process.execPath,[helper,...oldArgs]);assert.equal(r.code,0,r.err);const oldLease=JSON.parse(r.out),oldStatus=await get(oldLease.url+'/status');track(oldStatus.instance.pid);
  const registryFile=path.join(state,kind,'server.json'),registryBefore=fs.readFileSync(registryFile,'utf8'),nativeBefore=fs.readFileSync(nativeLog,'utf8');
  const renamed=await run(process.execPath,[helper,...args(kind,p)]);assert.notEqual(renamed.code,0);assert.match(renamed.err,/still running as.*readable model name/i);assert.match(renamed.err,/session|restart|exits/i);
  assert.equal(fs.readFileSync(registryFile,'utf8'),registryBefore,'failed name migration must preserve every original lease');assert.equal(fs.readFileSync(nativeLog,'utf8'),nativeBefore,'failed name migration must not start another native process');assert.deepEqual((await get(oldLease.url+'/status')).instance,oldStatus.instance);
  assert.equal((await run(process.execPath,[helper,'release',kind,state,oldLease.lease])).code,0);cleanupPids.delete(oldStatus.instance.pid);await assert.rejects(get(oldLease.url+'/status'));
  const fresh=await run(process.execPath,[helper,...args(kind,p)]);assert.equal(fresh.code,0,fresh.err);const freshLease=JSON.parse(fresh.out),freshStatus=await get(freshLease.url+'/status');track(freshStatus.instance.pid);assert.equal(freshStatus.instance.model,nativeId(newId));assert.equal(freshLease.model,newId);
  assert.equal((await run(process.execPath,[helper,'release',kind,state,freshLease.lease])).code,0);cleanupPids.delete(freshStatus.instance.pid);await assert.rejects(get(freshLease.url+'/status'));
 }
 ok('legacy names keep their live leases until exit; fresh starts use readable names');
 // A localized or otherwise unverifiable start stamp is not proof that a
 // live PID has exited. Preserve both its registration and every lease.
 const unverifiedArgs=args('qwen36',p2);unverifiedArgs[3]='local/qwen36-vision';
 const unverified=await run(process.execPath,[helper,...unverifiedArgs]);assert.equal(unverified.code,0,unverified.err);const unverifiedLease=JSON.parse(unverified.out),unverifiedStatus=await get(unverifiedLease.url+'/status');track(unverifiedStatus.instance.pid);
 const secondUnverified=await run(process.execPath,[helper,...unverifiedArgs]);assert.equal(secondUnverified.code,0,secondUnverified.err);const secondUnverifiedLease=JSON.parse(secondUnverified.out);
 const unverifiedFile=path.join(state,'qwen36/server.json'),verifiedRecord=JSON.parse(fs.readFileSync(unverifiedFile,'utf8'));assert.equal(verifiedRecord.leases.length,2);
 const badProcess=structuredClone(verifiedRecord);badProcess.process.stamp='fixture localized start stamp';fs.writeFileSync(unverifiedFile,JSON.stringify(badProcess));const badProcessBytes=fs.readFileSync(unverifiedFile,'utf8');
 for(const request of [args('qwen36',p2),['release','qwen36',state,unverifiedLease.lease]]){
  const rejected=await run(process.execPath,[helper,...request]);assert.notEqual(rejected.code,0);assert.match(rejected.err,/process identity cannot be verified/);assert.equal(fs.readFileSync(unverifiedFile,'utf8'),badProcessBytes);assert.deepEqual((await get(unverifiedLease.url+'/status')).instance,unverifiedStatus.instance);
 }
 const badLease=structuredClone(verifiedRecord);badLease.leases[0].session.stamp='fixture localized lease start stamp';fs.writeFileSync(unverifiedFile,JSON.stringify(badLease));const badLeaseBytes=fs.readFileSync(unverifiedFile,'utf8');
 const unverifiedRelease=await run(process.execPath,[helper,'release','qwen36',state,unverifiedLease.lease]);assert.notEqual(unverifiedRelease.code,0);assert.match(unverifiedRelease.err,/identity cannot be verified/);assert.equal(fs.readFileSync(unverifiedFile,'utf8'),badLeaseBytes);assert.deepEqual((await get(unverifiedLease.url+'/status')).instance,unverifiedStatus.instance);
 fs.writeFileSync(unverifiedFile,JSON.stringify(verifiedRecord));assert.equal((await run(process.execPath,[helper,'release','qwen36',state,unverifiedLease.lease])).code,0);assert.deepEqual((await get(unverifiedLease.url+'/status')).instance,unverifiedStatus.instance);assert.equal(JSON.parse(fs.readFileSync(unverifiedFile,'utf8')).leases.length,1);assert.equal((await run(process.execPath,[helper,'release','qwen36',state,secondUnverifiedLease.lease])).code,0);cleanupPids.delete(unverifiedStatus.instance.pid);await assert.rejects(get(unverifiedLease.url+'/status'));ok('live process and lease stamp mismatches preserve multiple leases without rewriting registrations');

 const qwen38Leases=[];
 for(const [kind,id,p] of [['qwen38','splash/qwen3.8-27b',p3],['qwen38-huihui','splash-huihui/qwen3.8-27b',p4]]){
  const r=await run(process.execPath,[helper,'acquire',kind,state,id,path.join(runtime,kind),path.join(runtime,'draft'),String(p),'262144',String(process.pid),binary,'3']);assert.equal(r.code,0,r.err);const lease=JSON.parse(r.out),status=await get(lease.url+'/status');track(status.instance.pid);assert.equal(status.instance.model,id);assert.equal(lease.context,131072);qwen38Leases.push({kind,lease,pid:status.instance.pid});
 }
 const original=qwen38Leases[0],huihui=qwen38Leases[1];assert.notEqual(original.pid,huihui.pid);
 assert.equal((await run(process.execPath,[helper,'release',original.kind,state,original.lease.lease])).code,0);cleanupPids.delete(original.pid);await assert.rejects(get(original.lease.url+'/status'));assert.equal((await get(huihui.lease.url+'/status')).instance.pid,huihui.pid);
 assert.equal((await run(process.execPath,[helper,'release',huihui.kind,state,huihui.lease.lease])).code,0);cleanupPids.delete(huihui.pid);await assert.rejects(get(huihui.lease.url+'/status'));ok('Qwen3.8 original and uncensored runtimes own independent listeners and cleanup');
 // GGUF Unbound uses a model file plus the matching vision projector; all
 // other kinds continue requiring directory checkpoints.
 const unboundArgs=(target=unboundModel,projector=unboundProjector,draft=path.join(runtime,'draft'))=>['acquire','inkling-unbound',state,'inkling-2-mini-unbound-v3',target,draft,String(p5),'1010000',String(process.pid),binary,'3',projector];
 const beforeInvalidUnbound=fs.readFileSync(nativeLog,'utf8');
 const directoryTarget=args('inkling',p1);directoryTarget[4]=unboundModel;
 for(const request of [unboundArgs(path.join(runtime,'inkling')),unboundArgs(unboundModel,path.join(runtime,'other')),unboundArgs(unboundModel,path.join(runtime,'missing.gguf')),unboundArgs().slice(0,-1),unboundArgs(unboundModel,unboundProjector,unboundModel),directoryTarget]){
  const invalid=await run(process.execPath,[helper,...request]);assert.notEqual(invalid.code,0,'invalid GGUF/projector/draft source accepted');
 }
 assert.equal(fs.readFileSync(nativeLog,'utf8'),beforeInvalidUnbound);ok('GGUF Unbound requires file target and projector, directory draft; MLX target rules remain unchanged');
 const ub=await run(process.execPath,[helper,...unboundArgs()]);assert.equal(ub.code,0,ub.err);const ul=JSON.parse(ub.out),us=await get(ul.url+'/status');track(us.instance.pid);assert.equal(ul.model,'inkling-2-mini-unbound-v3');assert.equal(us.instance.model,'splash/inkling-2-mini-unbound-v3');assert.deepEqual((await get(ul.url+'/v1/models')).data.map(x=>x.id),['inkling-2-mini-unbound-v3','splash/inkling-2-mini-unbound-v3']);assert.equal(ul.context,786432);
 const ub2=await run(process.execPath,[helper,...unboundArgs()]);assert.equal(ub2.code,0,ub2.err);const ul2=JSON.parse(ub2.out);assert.equal((await get(ul.url+'/status')).instance.pid,us.instance.pid);
 const unboundRegistry=path.join(state,'inkling-unbound/server.json'),unboundRecord=fs.readFileSync(unboundRegistry,'utf8');
 for(const request of [unboundArgs(otherModel),unboundArgs(unboundModel,otherProjector),unboundArgs(unboundModel,unboundProjector,path.join(runtime,'other'))]){
  const changed=await run(process.execPath,[helper,...request]);assert.notEqual(changed.code,0);assert.match(changed.err,/another Splash configuration/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),unboundRecord);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);
 }
 ok('GGUF target, draft and projector are bound to one shared native configuration');
 const wrongUnboundModel=JSON.parse(unboundRecord);wrongUnboundModel.model='splash/inkling-2-mini-unbound-v3';wrongUnboundModel.nativeModel='splash/inkling-2-mini-unbound-v3';delete wrongUnboundModel.mmproj;fs.writeFileSync(unboundRegistry,JSON.stringify(wrongUnboundModel));const wrongUnboundBytes=fs.readFileSync(unboundRegistry,'utf8');
 const wrongUnboundRelease=await run(process.execPath,[helper,'release','inkling-unbound',state,ul.lease]);assert.notEqual(wrongUnboundRelease.code,0);assert.match(wrongUnboundRelease.err,/record model does not match its runtime kind/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),wrongUnboundBytes);assert.equal(JSON.parse(fs.readFileSync(unboundRegistry)).leases.length,2);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);fs.writeFileSync(unboundRegistry,unboundRecord);ok('joint model/native-model and missing-projector tampering cannot bypass multi-lease ownership');
 const assemblyFile=path.join(assembled,'model.json'),assemblyBefore=fs.readFileSync(assemblyFile,'utf8'),projectorLink=path.join(assembled,'vision/mmproj.gguf');
 for(const mode of ['metadata','link','vision']){
  if(mode==='metadata'){const altered=JSON.parse(assemblyBefore);altered.files['vision/mmproj.gguf'].path=otherProjector;fs.writeFileSync(assemblyFile,JSON.stringify(altered));}
  else if(mode==='link'){fs.unlinkSync(projectorLink);fs.symlinkSync(otherProjector,projectorLink);}
  else fs.writeFileSync(hideVision,'fixture');
  // Acquisition and even a multi-lease release verify the actual owned
  // native assembly, not just the configured path in the lease record.
  const refused=await run(process.execPath,[helper,'acquire',...unboundArgs().slice(1)]);assert.notEqual(refused.code,0);assert.match(refused.err,/identity cannot be verified/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),unboundRecord);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);
  const refusedRelease=await run(process.execPath,[helper,'release','inkling-unbound',state,ul.lease]);assert.notEqual(refusedRelease.code,0);assert.match(refusedRelease.err,/identity cannot be verified/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),unboundRecord);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);
  fs.writeFileSync(assemblyFile,assemblyBefore);fs.unlinkSync(projectorLink);fs.symlinkSync(unboundProjector,projectorLink);fs.rmSync(hideVision,{force:true});
 }
 ok('GGUF projector metadata, physical link and vision identity are verified before reuse');
 assert.equal((await run(process.execPath,[helper,'release','inkling-unbound',state,ul.lease])).code,0);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);
 const lastUnboundRecord=fs.readFileSync(unboundRegistry,'utf8'),missingProjector=JSON.parse(lastUnboundRecord);delete missingProjector.mmproj;fs.writeFileSync(unboundRegistry,JSON.stringify(missingProjector));const missingProjectorBytes=fs.readFileSync(unboundRegistry,'utf8');
 const missingProjectorStop=await run(process.execPath,[helper,'release','inkling-unbound',state,ul2.lease]);assert.notEqual(missingProjectorStop.code,0);assert.match(missingProjectorStop.err,/identity (?:changed|cannot be verified)/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),missingProjectorBytes);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);fs.writeFileSync(unboundRegistry,lastUnboundRecord);
 fs.unlinkSync(projectorLink);fs.symlinkSync(otherProjector,projectorLink);
 const unverifiedUnboundStop=await run(process.execPath,[helper,'release','inkling-unbound',state,ul2.lease]);assert.notEqual(unverifiedUnboundStop.code,0);assert.match(unverifiedUnboundStop.err,/identity (?:changed|cannot be verified)/);assert.equal(fs.readFileSync(unboundRegistry,'utf8'),lastUnboundRecord);assert.deepEqual((await get(ul.url+'/status')).instance,us.instance);
 fs.unlinkSync(projectorLink);fs.symlinkSync(unboundProjector,projectorLink);
 assert.equal((await run(process.execPath,[helper,'release','inkling-unbound',state,ul2.lease])).code,0);cleanupPids.delete(us.instance.pid);await assert.rejects(get(ul.url+'/status'));ok('GGUF Unbound shares leases and final cleanup requires a recorded exact original projector');
 // A full isolated CLI launch, including Claude-facing native Messages request.
 for(const d of ['bin','lib','providers'])fs.mkdirSync(path.join(fixture,d),{recursive:true});
 for(const f of ['crouter','crouter-models','gateway'])fs.copyFileSync(path.join(root,'bin',f),path.join(fixture,'bin',f));
 fs.copyFileSync(path.join(root,'VERSION'),path.join(fixture,'VERSION'));
 for(const f of fs.readdirSync(path.join(root,'lib')))if(/\.(sh|js|mjs)$/.test(f))fs.copyFileSync(path.join(root,'lib',f),path.join(fixture,'lib',f));
 fs.copyFileSync(path.join(root,'providers/splash.sh'),path.join(fixture,'providers/splash.sh'));
 const capture=path.join(tmp,'claude.json'),crashGate=path.join(tmp,'crash-gate'),gateCrashed=path.join(tmp,'gate-crashed');const claude=path.join(tmp,'claude');fs.writeFileSync(claude,`#!${process.execPath}\nconst fs=require('node:fs'),http=require('node:http');fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({env:process.env,args:process.argv.slice(2),enteredAt:Date.now(),backendWasReady:fs.existsSync(${JSON.stringify(nativeReady)})}));if(fs.existsSync(${JSON.stringify(delayNative)}))fs.writeFileSync(${JSON.stringify(nativeAllow)},'client entered');const u=new URL(process.env.ANTHROPIC_BASE_URL+'/v1/messages');const p=http.request(u,{method:'POST',headers:{'content-type':'application/json'}},r=>{let s='';r.on('data',c=>s+=c);r.on('end',()=>{if(JSON.parse(s).content[0].text!=='OK'||JSON.parse(s).model!==process.env.ANTHROPIC_MODEL)process.exitCode=5;else if(fs.existsSync(${JSON.stringify(crashGate)})){const path=require('node:path'),{execFileSync}=require('node:child_process'),base=${JSON.stringify(tmp)};const dir=fs.readdirSync(base).filter(n=>n.startsWith('crouter-splash-session.')).map(n=>path.join(base,n)).find(d=>{try{return JSON.parse(fs.readFileSync(path.join(d,'frontend.json'),'utf8')).url===process.env.ANTHROPIC_BASE_URL;}catch{return false;}});if(!dir)throw Error('fixture gate not found');const owner=JSON.parse(fs.readFileSync(path.join(dir,'owner.json'),'utf8')),gate=JSON.parse(fs.readFileSync(path.join(dir,'gate.json'),'utf8'));const actual=execFileSync('ps',['-p',String(owner.pid),'-o','ppid=','-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim(),match=/^(\\d+)\\s+(.+)$/.exec(actual);if(owner.role!=='gate'||gate.pid!==owner.pid||gate.stamp!==owner.stamp||!match||Number(match[1])!==owner.parent||match[2].trim()!==owner.stamp)throw Error('fixture gate identity not verified');process.kill(owner.pid,'SIGKILL');fs.writeFileSync(${JSON.stringify(gateCrashed)},String(owner.pid));}});});p.end(JSON.stringify({model:process.env.ANTHROPIC_MODEL,messages:[{role:'user',content:'OK'}],max_tokens:1}));`,{mode:0o755});
 const env={SPLASH_BIN:binary,SPLASH_INKLING_PORT:String(p1),SPLASH_QWEN36_PORT:String(p2),SPLASH_QWEN38_PORT:String(p3),SPLASH_QWEN38_HUIHUI_PORT:String(p4),SPLASH_INKLING_UNBOUND_PORT:String(p5),SPLASH_QWEN4_PORT:String(p6),SPLASH_INKLING_UNBOUND_MODEL_FILE:unboundModel,SPLASH_INKLING_UNBOUND_MMPROJ_FILE:unboundProjector,SPLASH_INKLING_UNBOUND_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_INKLING_MODEL_DIR:path.join(runtime,'inkling'),SPLASH_INKLING_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_QWEN36_MODEL_DIR:path.join(runtime,'qwen36'),SPLASH_QWEN36_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_QWEN38_MODEL_DIR:path.join(runtime,'qwen38'),SPLASH_QWEN38_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_QWEN38_HUIHUI_MODEL_DIR:path.join(runtime,'qwen38-huihui'),SPLASH_QWEN38_HUIHUI_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_QWEN4_MODEL_DIR:path.join(runtime,'qwen4'),SPLASH_QWEN4_DRAFT_DIR:path.join(runtime,'draft'),SPLASH_STATE_DIR:path.join(tmp,'cli-registry'),TMPDIR:tmp,SPLASH_STARTUP_TIMEOUT_SECONDS:'3',CLAUDE_BIN:claude,CROUTER_PROVIDER_ASSETS:'0'};
 const before=fs.readFileSync(nativeLog,'utf8');for(const cmd of [['splash','--plan','--model','qwen3.6'],['splash','--apply-only','--model','inkling'],['splash','--apply-only','--model','qwen3.8'],['splash','--apply-only','--model','qwen3.8-huihui'],['splash','--apply-only','--model','qwen4'],['splash','--plan','--model','inkling-unbound'],['splash','--apply-only','--model','inkling-unbound-v3'],['models','splash','--list'],['all','--check']]){const r=await run(shell,[path.join(fixture,'bin/crouter'),...cmd],env);assert.equal(r.code,0,r.err);}
 assert.equal(fs.readFileSync(nativeLog,'utf8'),before);ok('plan save catalog and all-check do not start inference');
 for(const [alias,id,expectedContext,expectedPort] of [['qwen3.6','hauhau/qwen3.6-35b-a3b','131072',p2],['inkling','inkling-2-mini','786432',p1],['qwen3.8','splash/qwen3.8-27b','131072',p3],['qwen3.8-huihui','splash-huihui/qwen3.8-27b','131072',p4],['qwen4','splash/qwen4-35b-a3b','1048576',p6],['inkling-unbound','inkling-2-mini-unbound-v3','786432',p5]]){
  const r=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model',alias,'--once','-p','OK'],env);assert.equal(r.code,0,r.err);const child=JSON.parse(fs.readFileSync(capture));assert.equal(child.env.ANTHROPIC_MODEL,id);assert.equal(child.env.ANTHROPIC_BASE_URL,'http://127.0.0.1:'+expectedPort);assert.equal(child.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,expectedContext);assert.equal(child.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,expectedContext);assert.equal(child.env.CLAUDE_CODE_AUTO_MODE_SERVER,'0');assert.equal(child.env.ANTHROPIC_SMALL_FAST_MODEL,id);assert.equal(child.env.CLAUDE_CODE_SUBAGENT_MODEL,id);assert.equal(child.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,undefined);for(const tier of ['OPUS','SONNET','HAIKU'])assert.equal(child.env['ANTHROPIC_DEFAULT_'+tier+'_MODEL'],id);assert.equal(child.args.includes('--effort'),false);await assert.rejects(get('http://127.0.0.1:'+expectedPort+'/status'));
 }
 ok('CLI aliases native Messages same-model tiers defaults and cleanup');
 // The real dispatcher opens the mock interactive client while the native
 // listener is explicitly withheld. The client publishes its entry marker
 // before allowing readiness; no relative sleep or production timeout change.
 fs.writeFileSync(delayNative,'delay');
 const early=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','qwen3.6','--once'],{...env,SPLASH_STARTUP_TIMEOUT_SECONDS:'10'}); // fixture safety deadline only
 assert.equal(early.code,0,early.err);const earlyClient=JSON.parse(fs.readFileSync(capture));
 assert.equal(earlyClient.backendWasReady,false,'interactive client must enter before backend readiness');
 assert.ok(earlyClient.enteredAt<=Number(fs.readFileSync(nativeReady,'utf8')));
 assert.notEqual(earlyClient.env.ANTHROPIC_BASE_URL,'http://127.0.0.1:'+p2);
 assert.match(earlyClient.env.ANTHROPIC_BASE_URL,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
 assert.equal(earlyClient.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'262144');
 await assert.rejects(get('http://127.0.0.1:'+p2+'/status'));
 fs.rmSync(delayNative);fs.rmSync(nativeReady);fs.rmSync(nativeAllow);
 ok('interactive entry precedes native readiness and first request waits; exit releases exact lease');
 // Kill the real fixture gate only after the client has consumed a native
 // response. The original dispatcher must recover its exact durable claim.
 fs.writeFileSync(crashGate,'1');
 const gateCrashRun=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','qwen4','--once'],env);
 assert.equal(gateCrashRun.code,0,gateCrashRun.err);assert.ok(fs.existsSync(gateCrashed));
 await assert.rejects(get('http://127.0.0.1:'+p6+'/status'));
 assert.equal(fs.existsSync(path.join(env.SPLASH_STATE_DIR,'qwen4','server.json')),false);
 fs.rmSync(crashGate);ok('real dispatcher recovers native lease after its exact interactive gate crashes');
 const waited=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','qwen3.6','--once'],{...env,SPLASH_WAIT_FOR_READY:'1'});
 assert.equal(waited.code,0,waited.err);const waitedClient=JSON.parse(fs.readFileSync(capture));
 assert.equal(waitedClient.env.ANTHROPIC_BASE_URL,'http://127.0.0.1:'+p2);
 assert.equal(waitedClient.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'131072');
 await assert.rejects(get('http://127.0.0.1:'+p2+'/status'));
 ok('explicit wait recovery obtains actual smaller context without repeated provisional rejection');

 const beforePlans=fs.readFileSync(nativeLog,'utf8');
 for(const [aliases,id,expectedPort,expectedCap] of [
  [['inkling','inkling-2-mini'],'inkling-2-mini',p1,1010000],
  [['inkling-unbound','inkling-unbound-v3','inkling-2-mini-unbound-v3'],'inkling-2-mini-unbound-v3',p5,1010000],
  [['qwen3.6','qwen3.6-hauhau','hauhau/qwen3.6-35b-a3b'],'hauhau/qwen3.6-35b-a3b',p2,262144],
  [['qwen3.8','qwen3.8-original'],'splash/qwen3.8-27b',p3,262144],
  [['qwen3.8-huihui','qwen3.8-abliterated'],'splash-huihui/qwen3.8-27b',p4,262144],
  [['qwen4','qwen4-35b-a3b'],'splash/qwen4-35b-a3b',p6,1048576],
 ])for(const alias of aliases){
  const r=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--plan','--model',alias],env);assert.equal(r.code,0,r.err);const plan=JSON.parse(r.out);assert.equal(plan.model,id);assert.equal(plan.contextTokens,expectedCap);assert.equal(plan.source.origin,'http://127.0.0.1:'+expectedPort);assert.equal(plan.maxOutputTokens,null);assert.equal(plan.effort,null);for(const tier of ['opus','sonnet','haiku','subagent'])assert.equal(plan.tiers[tier],id);
 }
 assert.equal(fs.readFileSync(nativeLog,'utf8'),beforePlans);ok('readable model names and aliases keep exact identities and side-effect-free plans');
 for(const [aliasId,canonicalId,cap,expectedPort] of [['inkling','inkling-2-mini',1010000,p1],['qwen3.6','hauhau/qwen3.6-35b-a3b',262144,p2]]){
  const saved=await run(process.execPath,[path.join(fixture,'lib/model-state.js'),'write','splash',aliasId,String(cap),''],env);assert.equal(saved.code,0,saved.err);
  const planned=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--plan'],env);assert.equal(planned.code,0,planned.err);const plan=JSON.parse(planned.out);assert.equal(plan.model,canonicalId);assert.equal(plan.contextTokens,cap);assert.equal(plan.source.origin,'http://127.0.0.1:'+expectedPort);for(const tier of ['opus','sonnet','haiku','subagent'])assert.equal(plan.tiers[tier],canonicalId);
 }
 assert.equal(fs.readFileSync(nativeLog,'utf8'),beforePlans);ok('remembered aliases resolve to canonical names without loading models or losing context');

 for(const override of [{SPLASH_QWEN38_PORT:String(p1)},{SPLASH_QWEN38_HUIHUI_PORT:String(p3)},{SPLASH_QWEN38_PORT:'0'+p1},{SPLASH_QWEN38_PORT:'65536'},{SPLASH_QWEN38_HUIHUI_PORT:'not-a-port'},{SPLASH_INKLING_UNBOUND_PORT:String(p1)},{SPLASH_INKLING_UNBOUND_PORT:'0'+p5},{SPLASH_INKLING_UNBOUND_PORT:'65536'},{SPLASH_QWEN38_PORT:String(p5)},{SPLASH_QWEN4_PORT:String(p1)},{SPLASH_QWEN4_PORT:'0'+p6},{SPLASH_QWEN4_PORT:'65536'},{SPLASH_QWEN4_PORT:'not-a-port'}]){
  const r=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--plan','--model','qwen3.8'],{...env,...override});assert.notEqual(r.code,0,JSON.stringify(override));assert.match(r.err,/Splash .*ports/);
 }
 assert.equal(fs.readFileSync(nativeLog,'utf8'),beforePlans);ok('all six model listeners reject invalid and colliding ports before startup');
 const providerFile=path.join(fixture,'providers/splash.sh'),providerSource=fs.readFileSync(providerFile,'utf8');
 fs.writeFileSync(providerFile,providerSource+'\nAUTO_COMPACT_TOKENS=65536\n');
 const explicitCompact=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','inkling','--once','-p','OK'],env);assert.equal(explicitCompact.code,0,explicitCompact.err);assert.equal(JSON.parse(fs.readFileSync(capture)).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,'65536');
 fs.writeFileSync(providerFile,providerSource+'\nAUTO_COMPACT_TOKENS=900000\n');fs.rmSync(capture);
 const overCompact=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','inkling','--once','-p','OK'],env);assert.notEqual(overCompact.code,0);assert.match(overCompact.err,/auto-compaction window exceeds runtime context/);assert.equal(fs.existsSync(capture),false);await assert.rejects(get('http://127.0.0.1:'+p1+'/status'));fs.writeFileSync(providerFile,providerSource);ok('official automatic compaction and explicit smaller window; oversized window rejected with cleanup');
 const logRows=fs.readFileSync(nativeLog,'utf8').trim().split('\n').map(JSON.parse);for(const row of logRows){const flags=row.args.filter(a=>a.startsWith('--')),hasAlias=row.args.includes('--announce-served-name'),model=row.args[row.args.indexOf(hasAlias?'--served-model-name':'--model')+1],target=row.args[row.args.indexOf('--model-dir')+1];const expectedFlags=['--model','--model-dir','--draft-model','--port',...(hasAlias?['--served-model-name','--announce-served-name']:[]),...(model==='inkling-2-mini-unbound-v3'?['--mmproj']:[])];assert.deepEqual(flags,expectedFlags);assert.equal(row.args[row.args.indexOf('--model')+1],nativeId(model));if(hasAlias){assert.equal(model.includes('/'),false);assert.equal(row.args.includes('--served-model-name'),true);}if(model==='inkling-2-mini-unbound-v3'){assert.equal(target,fs.realpathSync(unboundModel));assert.equal(row.args[row.args.indexOf('--mmproj')+1],fs.realpathSync(unboundProjector));}if(model==='splash/qwen3.8-27b')assert.equal(target,fs.realpathSync(path.join(runtime,'qwen38')));if(model==='splash-huihui/qwen3.8-27b')assert.equal(target,fs.realpathSync(path.join(runtime,'qwen38-huihui')));if(model==='splash/qwen4-35b-a3b')assert.equal(target,fs.realpathSync(path.join(runtime,'qwen4')));}ok('all runtime launches preserve inference defaults');
 const qwen4GgufEnv={...env,SPLASH_QWEN4_MODEL_FILE:unboundModel,SPLASH_QWEN4_MMPROJ_FILE:unboundProjector};
 const qwen4InvalidMmproj=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','qwen4','--once','-p','OK'],{...env,SPLASH_QWEN4_MMPROJ_FILE:unboundProjector});assert.notEqual(qwen4InvalidMmproj.code,0);await assert.rejects(get('http://127.0.0.1:'+p6+'/status'));
 const beforeQwen4Gguf=fs.readFileSync(nativeLog,'utf8');
 const qwen4GgufRun=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--model','qwen4','--once','-p','OK'],qwen4GgufEnv);assert.equal(qwen4GgufRun.code,0,qwen4GgufRun.err);
 const qwen4GgufRow=JSON.parse(fs.readFileSync(nativeLog,'utf8').slice(beforeQwen4Gguf.length).trim());
 assert.deepEqual(qwen4GgufRow.args.filter(a=>a.startsWith('--')),['--model','--model-dir','--draft-model','--port','--mmproj']);
 assert.equal(qwen4GgufRow.args[qwen4GgufRow.args.indexOf('--model-dir')+1],fs.realpathSync(unboundModel));
 assert.equal(qwen4GgufRow.args[qwen4GgufRow.args.indexOf('--mmproj')+1],fs.realpathSync(unboundProjector));
 await assert.rejects(get('http://127.0.0.1:'+p6+'/status'));ok('Qwen4 accepts optional GGUF file + vision projector binding while rejecting directory projector overrides');
 fs.writeFileSync(path.join(fixture,'providers/dummy.sh'),'BASE_URL=http://127.0.0.1:1\nMODEL=dummy\nAUTH_MODE=none\n');
 const isolation=await run(shell,['-c',`die(){ echo "$*" >&2; exit 1; }; ROOT_DIR=${q(fixture)};PROVIDERS_DIR="$ROOT_DIR/providers";STATE_DIR=; . "$ROOT_DIR/lib/provider.sh";load_provider splash;RUNTIME_CONTEXT_TOKENS=1;load_provider dummy;test -z "$RUNTIME_CONTEXT_TOKENS$MODEL_ENDPOINT_OVERRIDES"`],env);assert.equal(isolation.code,0,isolation.err);ok('provider loading clears runtime context and endpoint overrides');
 const unknown=await run(shell,[path.join(fixture,'bin/crouter'),'splash','--plan','--model','other'],env);assert.notEqual(unknown.code,0);ok('unsupported model rejected before startup');
 console.log('PASS splash '+checks+' groups');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(nativeLogFile&&fs.existsSync(nativeLogFile))for(const row of fs.readFileSync(nativeLogFile,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse))if(row.stamp)cleanupPids.set(row.pid,row.stamp);for(const [pid,stamp] of cleanupPids)if(stamp&&birth(pid)===stamp)try{process.kill(pid,'SIGTERM')}catch{}fs.rmSync(tmp,{recursive:true,force:true});});
