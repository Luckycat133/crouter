'use strict';
// Ready receipts identify one exact durable registered-model lease and its
// immutable process pair. Sibling lease writes never replace that generation.
const fs=require('node:fs'),path=require('node:path');
const {readJson,readJsonSync}=require('./registry-snapshot.js');
const {KEY,modelKey,validateRecord,phaseOf}=require('./local-runtime-registry.js');
const {plan}=require('./local-runtime-plan.js');
const {identity,identityAsync,alive,sameBirth}=require('./session-process.js');
const {nativeIdentity,adapterIdentity,boundedInspection,connectRuntimePeer,STATUS_TIMEOUT_MS}=require('./local-runtime-endpoint.js');
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=v=>typeof v==='string'&&v.length>0&&!/[\0\r\n]/.test(v);
const proc=v=>object(v)&&Number.isSafeInteger(v.pid)&&v.pid>1&&v.pid<=2147483647&&text(v.stamp);
const same=(a,b)=>proc(a)&&proc(b)&&a.pid===b.pid&&a.stamp===b.stamp;
const copyProc=p=>Object.freeze({pid:p.pid,stamp:p.stamp});
const cap=v=>Number.isSafeInteger(v)&&v>0;
const endpoint=p=>`http://127.0.0.1:${p.backend==='splash'?p.nativePort:p.adapterPort}`;
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function invalid(){throw Error('registered local lease or endpoint identity cannot be verified');}
function expectedBinding(raw,root,token,owner){
 if(!path.isAbsolute(root)||!uuid(token)||!proc(owner))invalid();
 const p=plan(raw);
 return {key:modelKey(p),root:fs.realpathSync(root),configuration:p.binding,model:p.id,backend:p.backend,url:endpoint(p),cap:p.contextTokens,token,owner:copyProc(owner)};
}
function makeLeaseBinding(root,r,token,owner){
 validateRecord(r,r.key);
 if(phaseOf(r)!=='ready'||r.phase!=='ready'||!uuid(token)||!proc(owner)||!r.leases.some(l=>l.token===token&&same(l.session,owner)))invalid();
 return {schema:1,root,key:r.key,configuration:r.plan.binding,native:copyProc(r.native),adapter:r.adapter?copyProc(r.adapter):null,
   instance:r.instance,owner:copyProc(owner)};
}
function validateReceipt(result,expected){
 const b=result?.binding;
 if(!object(result)||result.key!==expected.key||result.lease!==expected.token||result.model!==expected.model||result.url!==expected.url||
   (result.context!==null&&!cap(result.context))||(expected.cap!=null&&(result.context===null||result.context>expected.cap))||
   !object(b)||b.schema!==1||b.root!==expected.root||b.key!==expected.key||b.configuration!==expected.configuration||!same(b.owner,expected.owner)||!proc(b.native)||
   (expected.backend==='splash'?(b.adapter!==null||!text(b.instance)) : (!proc(b.adapter)||b.adapter.pid===b.native.pid||b.instance!==null)))invalid();
 return Object.freeze({...result,binding:Object.freeze({...b,native:copyProc(b.native),adapter:b.adapter?copyProc(b.adapter):null,owner:copyProc(b.owner)})});
}
async function registeredRecord(binding,signal){
 if(signal?.aborted||!object(binding)||!path.isAbsolute(binding.root)||!KEY.test(binding.key))invalid();
 const dir=path.join(binding.root,binding.key);
 if(await fs.promises.realpath(dir)!==dir)invalid();
 const r=await readJson(path.join(dir,'server.json'),signal);
 validateRecord(r,binding.key);
 if(r.phase!=='ready'||r.plan.binding!==binding.configuration||!same(r.native,binding.native))invalid();
 return r;
}
async function processMatches(record,signal){const current=record&&await identityAsync(record.pid,signal);return !signal?.aborted&&alive(current)&&sameBirth(record,current);}
async function readLeaseRecord(receipt,signal){
 const b=receipt.binding,r=await registeredRecord(b,signal);
 if(r.plan.id!==receipt.model||endpoint(r.plan)!==receipt.url||r.instance!==b.instance||
   (r.adapter?!same(r.adapter,b.adapter):b.adapter!==null)||!r.leases.some(l=>l.token===receipt.lease&&same(l.session,b.owner)))invalid();
 return r;
}
async function readLease(receipt,signal){
 const b=receipt.binding;
 await readLeaseRecord(receipt,signal);
 const [owner,native,adapter]=await Promise.all([processMatches(b.owner,signal),processMatches(b.native,signal),b.adapter?processMatches(b.adapter,signal):true]);
 if(signal?.aborted||!owner||!native||!adapter)invalid();
 // A release can publish while ps is running. Re-read the durable exact
 // receipt after that asynchronous work without pinning sibling recordSeal.
 return readLeaseRecord(receipt,signal);
}
function adapterStartBinding(root,r){return JSON.stringify({schema:1,root,key:r.key,configuration:r.plan.binding,native:copyProc(r.native)});}
// This optional policy exists only on a registry-owned adapter. Standalone
// legacy adapters retain their existing deployment/transport behavior.
function bindRegisteredAdapter(raw,config){
 if(raw===undefined)return null;
 config=Object.freeze({...config});
 let binding;try{binding=JSON.parse(raw);}catch{invalid();}
 if(!object(binding)||binding.schema!==1||!text(binding.root)||!path.isAbsolute(binding.root)||!KEY.test(binding.key)||!hash(binding.configuration)||!proc(binding.native)||config.upstreamHost!=='127.0.0.1')invalid();
 const self=identity(process.pid);if(!alive(self))invalid();const own=copyProc(self);
 async function adapterRecord(signal){
  const r=await registeredRecord(binding,signal),p=r.plan;
  if(p.backend==='splash'||!same(r.adapter,own)||p.id!==config.model||p.nativePort!==config.upstreamPort||p.adapterPort!==config.listenPort||
    config.upstreamModel!==(p.backend==='mlx-vlm'?p.source:p.id)||!config.inheritDefaults)invalid();
  return r;
 }
 async function check(signal){
  const r=await adapterRecord(signal);
  if(!await processMatches(binding.native,signal))invalid();
  // A synchronous direct caller does not carry a private gate token. At
  // this shared adapter we can enforce the exact runtime generation and at
  // least one live lease, not assign that caller to one specific sibling.
  for(const l of r.leases)if(await processMatches(l.session,signal)){
    const latest=await adapterRecord(signal);
    if(latest.leases.some(x=>x.token===l.token&&same(x.session,l.session)))return latest;
  }
  invalid();
 }
 async function authorize(signal){
  try{return Boolean(await boundedInspection(Date.now()+STATUS_TIMEOUT_MS,signal,({signal})=>check(signal)));}catch{return false;}
 }
 async function preparePeer(signal){
  let peer,ok=false;
  try{
   const verified=await boundedInspection(Date.now()+STATUS_TIMEOUT_MS,signal,async({signal})=>{
    const r=await check(signal);peer=await connectRuntimePeer(r.native,r.plan.nativePort,signal);
    await check(signal);return peer;
   });
   if(!verified||signal?.aborted||peer.destroyed||peer.readableEnded||peer.writableEnded)invalid();
   ok=true;return peer;
  }catch{return null;}finally{if(!ok)peer?.destroy();}
 }
 return Object.freeze({authorize,preparePeer});
}
async function verifyResultFile(file,planFile,state,token,ownerPid){
 const owner=await identityAsync(Number(ownerPid));if(!alive(owner))invalid();
 const expected=expectedBinding(readJsonSync(planFile),state,token,owner),receipt=validateReceipt(await readJson(file),expected);
 const r=await readLease(receipt);
 // The synchronous direct URL is preserved. Both actual endpoint proofs
 // and the exact committed receipt must still hold at the handoff.
 const native=await nativeIdentity(r),adapter=await adapterIdentity(r);
 if(!native||!adapter?.bound||native.instance!==receipt.binding.instance)invalid();
 const capacity=native.context===null?(r.plan.contextTokens??null):r.plan.contextTokens==null?native.context:Math.min(native.context,r.plan.contextTokens);
 if(capacity!==receipt.context)invalid();
 await readLease(receipt);
 process.stdout.write(`${receipt.context??'-'}\t${receipt.url}`);
}
if(require.main===module){const [op,...args]=process.argv.slice(2);Promise.resolve().then(()=>{
 if(op!=='verify-result'||args.length!==5)invalid();return verifyResultFile(...args);
 }).catch(error=>{console.error('Local lease: '+error.message);process.exitCode=1;});}
module.exports={expectedBinding,makeLeaseBinding,validateReceipt,readLease,adapterStartBinding,bindRegisteredAdapter};
