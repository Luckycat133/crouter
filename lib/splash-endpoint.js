'use strict';
// Splash-specific native metadata over the shared exact TCP ownership proof.
const fs=require('node:fs'),path=require('node:path');
const {inspectionWindow}=require('./process-inspection.js');
const {identityAsync,inspectProcessCommand,alive,sameBirth}=require('./session-process.js');
const endpoint=require('./local-endpoint.js');
const {STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,boundedText,probeJson}=endpoint;

async function projectorIdentity(record,options){
  // The owned native assembly records and links the actual GGUF projector;
  // the status response itself has no trustworthy projector-path field.
  const scope=inspectionWindow({...options,timeoutMs:STATUS_TIMEOUT_MS});
  try{
    if(scope.expired())return false;
    const command=await inspectProcessCommand(record.process.pid,{signal:scope.signal,expiresAt:scope.expiresAt,timeoutMs:STATUS_TIMEOUT_MS});
    const match=command.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
    if(!match||!path.isAbsolute(match[1])||scope.expired())return false;
    const assembly=await fs.promises.realpath(match[1]);
    const metadata=JSON.parse(await boundedText(path.join(assembly,'model.json'),MAX_STATUS_BYTES,scope.signal));
    const matches=metadata?.target_format==='gguf'&&metadata.vision_format==='gguf'&&
      await fs.promises.realpath(metadata.model)===record.target&&
      await fs.promises.realpath(metadata.files?.['vision/mmproj.gguf']?.path)===record.mmproj&&
      await fs.promises.realpath(path.join(assembly,'vision/mmproj.gguf'))===record.mmproj;
    return !scope.expired()&&matches;
  }finally{scope.close();}
}
async function inspectNative(record,ready=true,options={}){
  const scope=inspectionWindow(options),bounded={signal:scope.signal,expiresAt:scope.expiresAt};
  try{
    if(scope.expired())return null;
    const s=await probeJson(record,'/status',bounded);
    if((ready&&!s.ready)||typeof s.instance?.id!=='string'||!s.instance.id||s.instance.pid!==record.process.pid||
      s.instance.model!==(record.nativeModel||record.model)||(record.instance&&s.instance.id!==record.instance)||
      await fs.promises.realpath(s.memory_plan?.model?.model_name)!==record.target)return null;
    if((record.mmproj||record.model==='inkling-2-mini-unbound-v3')&&
      (!record.mmproj||s.vision!==true||!await projectorIdentity(record,bounded)))return null;
    const models=await probeJson(record,'/v1/models',bounded);
    if(!Array.isArray(models.data)||!models.data.some(m=>m?.id===record.model))return null;
    if(record.nativeModel&&(models.data[0]?.id!==record.model||!models.data.some(m=>m?.id===record.nativeModel)))return null;
    const process=await identityAsync(record.process.pid,scope.signal,{expiresAt:scope.expiresAt});
    return !scope.expired()&&alive(process)&&sameBirth(record.process,process)?s:null;
  }catch{return null;}finally{scope.close();}
}
module.exports={...endpoint,inspectNative};
