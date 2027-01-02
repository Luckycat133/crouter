'use strict';
// Built-in Bonsai / Inkling presets. A fixed port and model-shaped health
// JSON are not ownership: capture the same-user listener generation, then
// attach metadata and inference to individually proven accepted sockets.
const fs=require('node:fs'),path=require('node:path');
const {runInspection}=require('./process-inspection.js');
const {identity,identityAsync,alive,sameBirth,stopOwned,STOP_TIMEOUT_MS}=require('./session-process.js');
const {parseListener,discoverListener,probeJson,bindExactPeer}=require('./local-endpoint.js');
const LIMIT=4*1024*1024,NATIVE_TIMEOUT=3000,ADAPTER_TIMEOUT=1000;
const PRESETS=Object.freeze({bonsai:{nativePort:8081,adapterPort:11439},'mlx-vlm':{nativePort:8082,adapterPort:11440},'llama-cpp':{nativePort:8085,adapterPort:11441}});
const proc=r=>r&&Number.isSafeInteger(r.pid)&&r.pid>1&&r.pid<=2147483647&&typeof r.stamp==='string'&&r.stamp.length>0&&r.stamp.length<=256;
const same=(a,b)=>Boolean(proc(a)&&proc(b)&&a.pid===b.pid&&a.stamp===b.stamp);
const copy=r=>({pid:r.pid,stamp:r.stamp});
const text=s=>typeof s==='string'&&s.length>0&&s.length<=65536;
const modelFor=(provider,model)=>provider==='bonsai'?model==='ternary-bonsai-2.5-27b':provider==='mlx-vlm'?['inkling-2-mini','inkling-2-mini:latest'].includes(model):provider==='llama-cpp'&&model==='inkling-2-mini-unbound-v3';
const contextFor=(provider,value)=>provider==='llama-cpp'?[524288,1048576].includes(value):provider==='bonsai'?value===262144:value===1048576;
function conflict(message='Local preset endpoint is occupied or cannot be verified'){const e=Error(message);e.code='ERR_LEGACY_CONFLICT';return e;}
function invalid(){throw conflict('Invalid local preset identity or binding');}
function preset(provider,model,context){
 const ports=PRESETS[provider];if(!Object.hasOwn(PRESETS,provider)||!modelFor(provider,model)||!contextFor(provider,context))invalid();
 return {schema:1,provider,model,context,...ports};
}
function run(binary,args,timeout,maxBytes=65536){return runInspection(binary,args,{timeoutMs:timeout,maxBytes,captureStderr:true});}
async function listener(port,options){
 try{return await discoverListener(port,options);}
 catch(error){throw conflict(error.message);}
}
const real=file=>fs.realpathSync(file);
function validateNative(plan,directory,health,models,props,declared){
 if(!Array.isArray(models?.data))invalid();
 if(plan.provider!=='llama-cpp'&&health?.status==='healthy'){
  const wanted=real(path.join(directory,plan.provider==='bonsai'?'models/Ternary-Bonsai-2.5-27B-mlx-2bit':'model'));
  if(health.model_ready===false||real(health.loaded_model)!==wanted)invalid();
  const match=models.data.find(row=>{try{return real(row.id)===wanted;}catch{return false;}});if(!match)invalid();
  return {backend:'mlx-vlm',upstreamModel:match.id,source:wanted};
 }
 if(plan.provider==='mlx-vlm'||health?.status!=='ok'||!text(declared?.model_path))invalid();
 if(plan.provider==='llama-cpp'&&(declared.alias!==plan.model||declared.context_tokens!==plan.context||!path.isAbsolute(declared.model_path)))invalid();
 const wanted=real(declared.model_path);
 if(real(props?.model_path)!==wanted||!models.data.some(row=>row?.id===plan.model))invalid();
 if(plan.provider==='llama-cpp'&&(!fs.statSync(wanted).isFile()||!Number.isSafeInteger(props.default_generation_settings?.n_ctx)||props.default_generation_settings.n_ctx<plan.context))invalid();
 return {backend:'llama-cpp',upstreamModel:plan.model,source:wanted};
}
async function declaration(provider,directory){
 const file=path.join(directory,provider==='bonsai'?'scripts/start_bonsai25_agent_server.sh':'start-server.sh');
 fs.accessSync(file,fs.constants.X_OK);const result=await run(file,['--check'],STOP_TIMEOUT_MS,LIMIT);
 if(result.error)invalid();return JSON.parse(result.stdout);
}
function binding(raw){
 if(!raw||raw.schema!==1)invalid();
 const p=preset(raw.provider,raw.model,raw.context);
 if(raw.nativePort!==p.nativePort||raw.adapterPort!==p.adapterPort||!proc(raw.native)||!text(raw.upstreamModel)||!text(raw.source)||!path.isAbsolute(raw.source)||
   !['mlx-vlm','llama-cpp'].includes(raw.backend)||(raw.provider==='mlx-vlm'&&raw.backend!=='mlx-vlm')||(raw.provider==='llama-cpp'&&raw.backend!=='llama-cpp')||
   (raw.backend==='llama-cpp'&&raw.upstreamModel!==raw.model))invalid();
 return Object.freeze({...p,backend:raw.backend,upstreamModel:raw.upstreamModel,source:raw.source,native:Object.freeze(copy(raw.native))});
}
const defaultIO={listener,probe:(r,port,route,timeout)=>probeJson({process:r,port},route,{timeout,maxBytes:LIMIT}),declaration};
async function nativeIdentity(plan,directory,expected=null,io=defaultIO){
 const r=await io.listener(plan.nativePort);
 if(!r)return null;
 if(expected&&!same(expected,r))throw conflict('Local native listener does not belong to this startup child');
 try{
  const h=await io.probe(r,plan.nativePort,'/health',NATIVE_TIMEOUT);
  const models=await io.probe(r,plan.nativePort,'/v1/models',NATIVE_TIMEOUT);
  let props,declared;
  if(h?.status==='ok'&&plan.provider!=='mlx-vlm'){
   declared=await io.declaration(plan.provider,directory);
   props=await io.probe(r,plan.nativePort,'/props',NATIVE_TIMEOUT);
  }
  const checked=validateNative(plan,directory,h,models,props,declared);
  if(!same(r,await io.listener(plan.nativePort)))throw conflict('Local native listener changed during readiness');
  return binding({...plan,...checked,native:r});
 }catch{
  // A launched native can be loading within the existing 180/300 polls;
  // a competing/changed listener is never another candidate to adopt.
  if(expected){const current=await io.listener(plan.nativePort);if(!current||same(expected,current))return null;}
  throw conflict('Local native endpoint cannot be verified');
 }
}
function healthBinding(b,h,{allowUnbound=false}={}){
 if(h?.service!=='crouter-mlx-anthropic-adapter'||h.model!==b.model||h.upstream!=='127.0.0.1:'+b.nativePort||h.inherit_defaults!==true)invalid();
 if(b.backend==='mlx-vlm'?real(h.upstream_model)!==b.source:h.upstream_model!==b.upstreamModel)invalid();
 // An explicitly pre-existing, compatible standalone adapter may still be
 // reused by the two retained Inkling presets; it cannot be represented as
 // a generation-bound adapter. A crouter-spawned adapter must prove binding.
 if(h.registered_native_binding!==undefined)invalid();
 if(h.legacy_native_binding===undefined&&allowUnbound)return false;
 if(h.legacy_native_binding?.schema!==1||!same(h.legacy_native_binding.native,b.native))invalid();
 return true;
}
async function adapterIdentity(raw,expected=null,io=defaultIO){
 const b=binding(raw),r=await io.listener(b.adapterPort);
 if(!r)return null;
 if(expected&&!same(expected,r))throw conflict('Local adapter listener does not belong to this startup child');
 let h;try{h=await io.probe(r,b.adapterPort,'/health',ADAPTER_TIMEOUT);}
 catch(error){if(expected&&same(r,await io.listener(b.adapterPort)))return null;throw conflict('Local adapter health cannot be verified');}
 const reported=healthBinding(b,h,{allowUnbound:!expected&&b.provider!=='bonsai'});
 // Only the exact child spawned with our binding is a managed proof.
 // A borrowed adapter's health can report a valid marker, but this session
 // has no independent authority over its launch configuration.
 const bound=Boolean(expected&&reported);
 if(!same(r,await io.listener(b.adapterPort))||!same(b.native,await io.listener(b.nativePort)))invalid();
 return Object.freeze({...b,adapter:Object.freeze(copy(r)),bound});
}
function validateReady(raw,{provider,model,context,url}={}){
 const b=binding(raw);
 if(!proc(raw.adapter)||raw.adapter.pid===b.native.pid||typeof raw.bound!=='boolean'||(b.provider==='bonsai'&&!raw.bound)||
    provider!==undefined&&b.provider!==provider||model!==undefined&&b.model!==model||context!==undefined&&b.context!==context||url!==undefined&&url!=='http://127.0.0.1:'+b.adapterPort)invalid();
 return Object.freeze({...b,adapter:Object.freeze(copy(raw.adapter)),bound:raw.bound});
}
async function processMatches(r,signal){const current=await identityAsync(r.pid,signal);return !signal?.aborted&&alive(current)&&sameBirth(r,current);}
async function readyProcesses(raw,signal){const r=validateReady(raw);const state=await Promise.all([processMatches(r.native,signal),processMatches(r.adapter,signal)]);return !signal?.aborted&&state.every(Boolean);}
function bindLegacyAdapter(raw,config){
 let value;try{value=JSON.parse(raw);}catch{invalid();}
 const b=binding(value);
 if(config.upstreamHost!=='127.0.0.1'||config.listenPort!==b.adapterPort||config.upstreamPort!==b.nativePort||config.model!==b.model||config.upstreamModel!==b.upstreamModel||!config.inheritDefaults||(b.backend==='mlx-vlm'&&real(config.upstreamModel)!==b.source))invalid();
 // The same bounded pre-dial pool as unified external admission, but keep
 // the native preset's original three-second status/proof budget.
 return Object.freeze({...bindExactPeer(b.native,b.nativePort,{timeoutMs:NATIVE_TIMEOUT}),health:Object.freeze({schema:1,native:b.native})});
}
function childRecord(pid,parent){
 const r=identity(Number(pid)),p=identity(Number(parent));
 if(!proc(r)||!alive(r)||!alive(p)||r.parent!==p.pid||r.pid===p.pid)invalid();
 return {...copy(r),parent:p.pid,parentStamp:p.stamp,role:'legacy local startup child'};
}
async function stopChild(raw,parent){
 const p=identity(Number(parent));if(!proc(raw)||raw.parent!==p?.pid||raw.parentStamp!==p.stamp||!alive(p))invalid();
 return stopOwned(raw,Date.now()+STOP_TIMEOUT_MS,{directChild:true});
}
async function command(args,io=defaultIO){
 const [op,...rest]=args;
 if(op==='listener'&&rest.length===1){const port=Number(rest[0]);if(!Object.values(PRESETS).some(p=>[p.nativePort,p.adapterPort].includes(port)))invalid();return io.listener(port);}
 if(op==='child'&&rest.length===2)return childRecord(...rest);
 if(op==='stop'&&rest.length===2){await stopChild(JSON.parse(rest[0]),rest[1]);return true;}
 if(op==='native'&&(rest.length===4||rest.length===5)){
  const [provider,directory,model,context,expected]=rest;
  return nativeIdentity(preset(provider,model,Number(context)),directory,expected?JSON.parse(expected):null,io);
 }
 if(op==='adapter'&&(rest.length===1||rest.length===2))return adapterIdentity(JSON.parse(rest[0]),rest[1]?JSON.parse(rest[1]):null,io);
 if(op==='upstream'&&rest.length===1)return binding(JSON.parse(rest[0])).upstreamModel;
 if(op==='bound'&&rest.length===1)return String(validateReady(JSON.parse(rest[0])).bound);
 invalid();
}
function main(args,io){return command(args,io).then(result=>{
 // Exit 3 alone is a checked absence/loading observation. Node/import/
 // inspection failures (including generic exit 1) must never mean empty.
 if(result===null){process.exitCode=3;return;}
 process.stdout.write(typeof result==='string'?result:JSON.stringify(result));
}).catch(error=>{console.error('Local preset: '+error.message);process.exitCode=2;});}
if(require.main===module)main(process.argv.slice(2));
module.exports={parseListener,listener,preset,binding,validateNative,nativeIdentity,healthBinding,adapterIdentity,validateReady,readyProcesses,bindLegacyAdapter,defaultIO,main};
