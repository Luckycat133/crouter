'use strict';
// Provider metadata is only evidence after the connected peer belongs to the
// actual registered process. Keep the original generic status probe limits.
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');
const {identityAsync,alive,sameBirth}=require('./session-process.js');
const {probeJson,boundedText,connectVerifiedPeer,canInspectPeer}=require('./local-endpoint.js');
const {engineId}=require('./local-runtime-plan.js');
const STATUS_TIMEOUT_MS=1500,MAX_STATUS_BYTES=4*1024*1024;
const context=n=>Number.isSafeInteger(n)&&n>0?n:null;
const real=fs.promises.realpath;
function json(process,port,route,options){return probeJson({process,port},route,{...options,timeout:STATUS_TIMEOUT_MS,maxBytes:MAX_STATUS_BYTES});}
async function live(record,signal){const current=record&&await identityAsync(record.pid,signal);return !signal?.aborted&&alive(current)&&sameBirth(record,current);}
async function projector(r,{signal,deadline=Infinity}){
 if(!r.plan.mmproj)return true;
 const budget=Math.min(STATUS_TIMEOUT_MS,deadline-Date.now());if(budget<=0)return false;
 const cmd=await new Promise(resolve=>execFile('ps',['-ww','-p',String(r.native.pid),'-o','command='],{encoding:'utf8',timeout:budget,maxBuffer:65536,signal,killSignal:'SIGKILL'},(error,stdout)=>resolve(error?'':stdout)));
 const m=cmd.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
 if(!m)return false;
 // Native assembly metadata can use source symlinks as before, unlike our
 // private registry documents. Preserve existing projector format semantics.
 const meta=JSON.parse(await boundedText(path.join(m[1],'model.json'),MAX_STATUS_BYTES,signal));
 return await real(meta.model)===r.plan.source&&await real(meta.files?.['vision/mmproj.gguf']?.path)===r.plan.mmproj&&await real(path.join(m[1],'vision/mmproj.gguf'))===r.plan.mmproj;
}
async function nativeIdentity(r,options={}){
 const {signal,deadline=Infinity}=options,p=r.plan;
 if(signal?.aborted||Date.now()>=deadline)return null;
 try{
  const models=await json(r.native,p.nativePort,'/v1/models',options);
  if(!Array.isArray(models.data))return null;
  let cap=null,instance=null;
  if(p.backend==='splash'){
   const s=await json(r.native,p.nativePort,'/status',options),name=engineId(p.id);
   if(!s.ready||s.instance?.pid!==r.native.pid||s.instance?.model!==name||typeof s.instance?.id!=='string'||!s.instance.id||r.instance&&s.instance.id!==r.instance||await real(s.memory_plan?.model?.model_name)!==p.source||!models.data.some(x=>x?.id===p.id)||!await projector(r,options))return null;
   cap=context(s.maximum_context_tokens);instance=s.instance.id;
  }else if(p.backend==='mlx-vlm'){
   const h=await json(r.native,p.nativePort,'/health',options);
   if(h.status!=='healthy'||h.model_ready===false||await real(h.loaded_model)!==p.source)return null;
   let advertised=false;for(const row of models.data){try{if(await real(row?.id)===p.source){advertised=true;break;}}catch{}}
   if(!advertised)return null;cap=context(h.effective_context_limit)||context(h.loaded_context_size);
  }else{
   const h=await json(r.native,p.nativePort,'/health',options),props=await json(r.native,p.nativePort,'/props',options);
   if(h.status!=='ok'||await real(props.model_path)!==p.source||!models.data.some(x=>x?.id===p.id))return null;
   cap=context(props.default_generation_settings?.n_ctx);
  }
  return Date.now()<deadline&&await live(r.native,signal)?{context:cap,instance}:null;
 }catch{return null;}
}
async function adapterIdentity(r,options={}){
 if(r.plan.backend==='splash')return {bound:true};
 if(!r.adapter)return null;
 try{
  const h=await json(r.adapter,r.plan.adapterPort,'/health',options),p=r.plan;
  if(h.service!=='crouter-mlx-anthropic-adapter'||h.model!==p.id||h.upstream!==`127.0.0.1:${p.nativePort}`||h.upstream_model!==(p.backend==='mlx-vlm'?p.source:p.id)||h.inherit_defaults!==true||!await live(r.adapter,options.signal))return null;
  return {bound:h.registered_native_binding===1};
 }catch{return null;}
}
// Do not let a readiness deadline escape when a sequence of probes or a PS
// lookup completes late. The inference socket's subsequent lifetime remains
// owned by the request scope, not the inspection timer.
async function boundedInspection(deadline,signal,operation){
 const remaining=deadline-Date.now();if(remaining<=0||signal?.aborted)return null;
 if(!Number.isFinite(remaining))return operation({deadline,signal});
 const stop=new AbortController(),timer=setTimeout(()=>stop.abort(),remaining);
 const checking=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
 try{const result=await operation({deadline,signal:checking});return checking.aborted||Date.now()>=deadline?null:result;}finally{clearTimeout(timer);}
}
function connectRuntimePeer(record,port,signal){return connectVerifiedPeer(record,port,signal,STATUS_TIMEOUT_MS);}
module.exports={STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,nativeIdentity,adapterIdentity,boundedInspection,connectRuntimePeer,canInspectPeer};
