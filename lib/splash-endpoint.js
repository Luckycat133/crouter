'use strict';
// Splash-specific native metadata over the shared exact TCP ownership proof.
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');
const {identityAsync,alive,sameBirth}=require('./session-process.js');
const endpoint=require('./local-endpoint.js');
const {STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,boundedText,probeJson}=endpoint;

async function projectorIdentity(record,signal,deadline=Infinity){
  // The owned native assembly records and links the actual GGUF projector;
  // the status response itself has no trustworthy projector-path field.
  const budget=Math.min(STATUS_TIMEOUT_MS,deadline-Date.now());
  if(budget<=0)return false;
  const command=await new Promise(resolve=>execFile('ps',['-ww','-p',String(record.process.pid),'-o','command='],
    {encoding:'utf8',timeout:budget,maxBuffer:65536,signal,killSignal:'SIGKILL'},(error,stdout)=>resolve(error?'':stdout)));
  const match=command.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
  if(!match||!path.isAbsolute(match[1]))return false;
  const assembly=await fs.promises.realpath(match[1]);
  const metadata=JSON.parse(await boundedText(path.join(assembly,'model.json'),MAX_STATUS_BYTES,signal));
  return metadata?.target_format==='gguf'&&metadata.vision_format==='gguf'&&
    await fs.promises.realpath(metadata.model)===record.target&&
    await fs.promises.realpath(metadata.files?.['vision/mmproj.gguf']?.path)===record.mmproj&&
    await fs.promises.realpath(path.join(assembly,'vision/mmproj.gguf'))===record.mmproj;
}
async function inspectNative(record,ready=true,options={}){
  const {signal:callerSignal,deadline=Infinity}=options;
  const remaining=deadline-Date.now();
  if(callerSignal?.aborted||remaining<=0)return null;
  const limit=Number.isFinite(remaining)?new AbortController():null;
  const timer=limit?setTimeout(()=>limit.abort(),remaining):null;
  const signal=limit?(callerSignal?AbortSignal.any([callerSignal,limit.signal]):limit.signal):callerSignal;
  const bounded={signal,deadline};
  try{
    if(signal?.aborted||Date.now()>=deadline)return null;
    const s=await probeJson(record,'/status',bounded);
    if((ready&&!s.ready)||typeof s.instance?.id!=='string'||!s.instance.id||s.instance.pid!==record.process.pid||
      s.instance.model!==(record.nativeModel||record.model)||(record.instance&&s.instance.id!==record.instance)||
      await fs.promises.realpath(s.memory_plan?.model?.model_name)!==record.target)return null;
    if((record.mmproj||record.model==='inkling-2-mini-unbound-v3')&&
      (!record.mmproj||s.vision!==true||!await projectorIdentity(record,signal,deadline)))return null;
    const models=await probeJson(record,'/v1/models',bounded);
    if(!Array.isArray(models.data)||!models.data.some(m=>m?.id===record.model))return null;
    if(record.nativeModel&&(models.data[0]?.id!==record.model||!models.data.some(m=>m?.id===record.nativeModel)))return null;
    const process=await identityAsync(record.process.pid,signal);
    return !signal?.aborted&&Date.now()<deadline&&alive(process)&&sameBirth(record.process,process)?s:null;
  }catch{return null;}finally{clearTimeout(timer);}
}
module.exports={...endpoint,inspectNative};
