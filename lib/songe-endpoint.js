'use strict';
// An explicitly configured Songe installation remains externally owned.
// Bind its witnessed process generation, never signal it or infer authority
// over its internal learner/native hop from its loopback HTTP metadata.
const {safeId}=require('./catalog-models.js');
const {discoverListener,bindExactPeer}=require('./local-endpoint.js');
const {identityAsync,alive}=require('./session-process.js');
const PROOF_TIMEOUT_MS=3000;
function origin(value){
 const match=/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
 if(!match||Number(match[1])>65535)throw Error('SONGE_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port');
 return 'http://127.0.0.1:'+match[1];
}
const identityText=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\0\r\n]/.test(value);
const processRecord=r=>Boolean(r&&Number.isSafeInteger(r.pid)&&r.pid>1&&r.pid<=2147483647&&identityText(r.stamp)&&r.stamp.length<=256);
const sameProcess=(a,b)=>Boolean(processRecord(a)&&processRecord(b)&&a.pid===b.pid&&a.stamp===b.stamp);
function serviceIdentity(value){
 if(value?.schema!==1||value.service_running!==true||!identityText(value.service_version)||!identityText(value.installation_id))throw Error('The configured endpoint is not a running Songe installation');
 return {installationId:value.installation_id,serviceVersion:value.service_version};
}
const sameService=(a,b)=>a?.installationId===b?.installationId&&a?.serviceVersion===b?.serviceVersion;
function receipt(raw,{url,model,upstreamModel}={}){
 if(!raw||raw.schema!==1||typeof raw.url!=='string'||origin(raw.url)!==raw.url||!safeId(raw.model)||!safeId(raw.upstreamModel)||
    !processRecord(raw.process)||!identityText(raw.installationId)||!identityText(raw.serviceVersion)||
    (raw.context!==null&&(!Number.isSafeInteger(raw.context)||raw.context<1||raw.context>1_000_000_000))||
    (url!==undefined&&origin(url)!==raw.url)||(model!==undefined&&model!==raw.model)||(upstreamModel!==undefined&&upstreamModel!==raw.upstreamModel))
   throw Error('Invalid Songe service binding');
 return Object.freeze({schema:1,url:raw.url,model:raw.model,upstreamModel:raw.upstreamModel,context:raw.context,installationId:raw.installationId,serviceVersion:raw.serviceVersion,
   process:Object.freeze({pid:raw.process.pid,stamp:raw.process.stamp})});
}
const sameReceipt=(a,b)=>a.schema===b.schema&&a.url===b.url&&a.model===b.model&&a.upstreamModel===b.upstreamModel&&a.context===b.context&&sameService(a,b)&&sameProcess(a.process,b.process);
async function discover(url,{signal,expiresAt}={}){
 const base=origin(url),port=Number(new URL(base).port);
 const owner=await discoverListener(port,{signal,expiresAt});
 if(!owner)throw Error('Songe service listener is unavailable');
 return {process:owner,port};
}
async function sameLiveProcess(r,signal,expiresAt){
 const current=await identityAsync(r.pid,signal,{expiresAt});return !signal?.aborted&&alive(current)&&sameProcess(r,current);
}
function bindSongeEndpoint(raw,config){
 const b=receipt(raw,{url:'http://127.0.0.1:'+config.upstreamPort,model:config.model,upstreamModel:config.upstreamModel});
 if(config.upstreamHost!=='127.0.0.1'||!config.inheritDefaults||config.allowAnyModel)throw Error('Invalid Songe adapter service binding');
 return Object.freeze({...bindExactPeer(b.process,config.upstreamPort,{timeoutMs:PROOF_TIMEOUT_MS}),health:Object.freeze({schema:1,process:b.process})});
}
module.exports={origin,serviceIdentity,sameService,sameProcess,receipt,sameReceipt,discover,sameLiveProcess,bindSongeEndpoint,PROOF_TIMEOUT_MS};
