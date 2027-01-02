'use strict';
// Provider metadata is only evidence after the connected peer belongs to the
// actual registered process. Keep the original generic status probe limits.
const fs=require('node:fs'),path=require('node:path');
const {inspectionWindow}=require('./process-inspection.js');
const {identityAsync,inspectProcessCommand,alive,sameBirth}=require('./session-process.js');
const {probeJson,boundedText,connectVerifiedPeer,canInspectPeer}=require('./local-endpoint.js');
const {engineId}=require('./local-runtime-plan.js');
const STATUS_TIMEOUT_MS=1500,MAX_STATUS_BYTES=4*1024*1024;
const context=n=>Number.isSafeInteger(n)&&n>0?n:null;
const real=fs.promises.realpath;
function json(process,port,route,options){return probeJson({process,port},route,{...options,timeout:STATUS_TIMEOUT_MS,maxBytes:MAX_STATUS_BYTES});}
async function live(record,scope){const current=record&&await identityAsync(record.pid,scope.signal,{expiresAt:scope.expiresAt});return !scope.expired()&&alive(current)&&sameBirth(record,current);}
async function projector(r,options){
 if(!r.plan.mmproj)return true;
 const scope=inspectionWindow({...options,timeoutMs:STATUS_TIMEOUT_MS});
 try{
  if(scope.expired())return false;
  const cmd=await inspectProcessCommand(r.native.pid,{signal:scope.signal,expiresAt:scope.expiresAt,timeoutMs:STATUS_TIMEOUT_MS});
  const m=cmd.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
  if(!m||scope.expired())return false;
  // Native assembly metadata may use source symlinks as before. Retain
  // its existing format and byte bound, with one shared proof deadline.
  const meta=JSON.parse(await boundedText(path.join(m[1],'model.json'),MAX_STATUS_BYTES,scope.signal));
  const matches=await real(meta.model)===r.plan.source&&await real(meta.files?.['vision/mmproj.gguf']?.path)===r.plan.mmproj&&await real(path.join(m[1],'vision/mmproj.gguf'))===r.plan.mmproj;
  return !scope.expired()&&matches;
 }finally{scope.close();}
}
async function nativeIdentity(r,options={}){
 const scope=inspectionWindow(options),p=r.plan;
 const checked={signal:scope.signal,expiresAt:scope.expiresAt};
 try{
  if(scope.expired())return null;
  const models=await json(r.native,p.nativePort,'/v1/models',checked);
  if(!Array.isArray(models.data))return null;
  let cap=null,instance=null;
  if(p.backend==='splash'){
   const s=await json(r.native,p.nativePort,'/status',checked),name=engineId(p.id);
   if(!s.ready||s.instance?.pid!==r.native.pid||s.instance?.model!==name||typeof s.instance?.id!=='string'||!s.instance.id||r.instance&&s.instance.id!==r.instance||await real(s.memory_plan?.model?.model_name)!==p.source||!models.data.some(x=>x?.id===p.id)||!await projector(r,checked))return null;
   cap=context(s.maximum_context_tokens);instance=s.instance.id;
  }else if(p.backend==='mlx-vlm'){
   const h=await json(r.native,p.nativePort,'/health',checked);
   if(h.status!=='healthy'||h.model_ready===false||await real(h.loaded_model)!==p.source)return null;
   let advertised=false;for(const row of models.data){try{if(await real(row?.id)===p.source){advertised=true;break;}}catch{}}
   if(!advertised)return null;cap=context(h.effective_context_limit)||context(h.loaded_context_size);
  }else{
   const h=await json(r.native,p.nativePort,'/health',checked),props=await json(r.native,p.nativePort,'/props',checked);
   if(h.status!=='ok'||await real(props.model_path)!==p.source||!models.data.some(x=>x?.id===p.id))return null;
   cap=context(props.default_generation_settings?.n_ctx);
  }
  return !scope.expired()&&await live(r.native,scope)?{context:cap,instance}:null;
 }catch{return null;}finally{scope.close();}
}
async function adapterIdentity(r,options={}){
 const scope=inspectionWindow(options);
 try{
  if(scope.expired())return null;
  if(r.plan.backend==='splash')return {bound:true};
  if(!r.adapter)return null;
  const h=await json(r.adapter,r.plan.adapterPort,'/health',{signal:scope.signal,expiresAt:scope.expiresAt}),p=r.plan;
  if(h.service!=='crouter-mlx-anthropic-adapter'||h.model!==p.id||h.upstream!==`127.0.0.1:${p.nativePort}`||h.upstream_model!==(p.backend==='mlx-vlm'?p.source:p.id)||h.inherit_defaults!==true||
    scope.expired()||!await live(r.adapter,scope))return null;
  return {bound:h.registered_native_binding===1};
 }catch{return null;}finally{scope.close();}
}
// Convert an absolute caller deadline once, pass the same monotonic expiry
// to nested probes, and never let fulfilled late evidence authorize readiness.
async function boundedInspection(deadline,signal,operation,{expiresAt}={}){
 const scope=inspectionWindow({deadline,signal,expiresAt});
 try{
  if(scope.expired())return null;
  const result=await operation({deadline,signal:scope.signal,expiresAt:scope.expiresAt});
  return scope.expired()?null:result;
 }finally{scope.close();}
}
function connectRuntimePeer(record,port,signal,options={}){return connectVerifiedPeer(record,port,signal,STATUS_TIMEOUT_MS,options);}
module.exports={STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,nativeIdentity,adapterIdentity,boundedInspection,connectRuntimePeer,canInspectPeer};
