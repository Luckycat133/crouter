'use strict';
// Read a bounded, direct loopback metadata snapshot and bind the exact
// selected public learner before acquiring any native Splash lease.
const path=require('node:path'),{spawnSync}=require('node:child_process');
const {requestJson}=require('./catalog.js');
const {resolveModel,contextLimit}=require('./songe-models.js');
const MAX_BYTES=2*1024*1024,REQUEST_TIMEOUT_MS=5000;
function origin(value){
  const match=/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
  if(!match||Number(match[1])>65535)throw Error('SONGE_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port');
  return 'http://127.0.0.1:'+match[1];
}
const identityText=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\0\r\n]/.test(value);
function serviceIdentity(value){
  if(value?.schema!==1||value.service_running!==true||!identityText(value.service_version)||!identityText(value.installation_id))throw Error('The configured endpoint is not a running Songe installation');
  return {installationId:value.installation_id,serviceVersion:value.service_version};
}
const sameIdentity=(a,b)=>a.installationId===b.installationId&&a.serviceVersion===b.serviceVersion;
function verifyBinding(binding,requested,selected,version,remaining){
  // The network-facing response has already been read, bounded and matched
  // to the selected alias. Python only parses local TOML and this JSON data.
  const result=spawnSync(binding.python,[path.join(__dirname,'songe-binding.py'),binding.config,requested,origin(binding.upstream),selected,'--state-stdin'],
    {input:JSON.stringify(version),encoding:'utf8',timeout:Math.max(1,Math.min(REQUEST_TIMEOUT_MS,remaining)),maxBuffer:65536});
  if(result.error||result.status!==0){
    const detail=typeof result.stderr==='string'?result.stderr.trim().slice(0,1024):'';
    throw Error('Songe/Splash binding could not be verified'+(detail?': '+detail:''));
  }
}
async function inspect({url,requested,preferred,ceiling,expected=null,binding=null}){
  const base=origin(url);
  // Retain the existing two 5s metadata budgets (plus the old 5s binding
  // probe if applicable), now including a final installation recheck.
  const end=Date.now()+(binding?15000:10000);
  const remaining=()=>end-Date.now();
  async function read(route,description){
    if(remaining()<=0)throw Error('Songe metadata deadline exceeded');
    try{return await requestJson(base+route,{timeoutMs:Math.min(REQUEST_TIMEOUT_MS,remaining()),maxBytes:MAX_BYTES});}
    catch(error){throw Error(description+': '+error.message);}
  }
  const first=serviceIdentity(await read('/api/state?service=1','Songe service metadata is unavailable'));
  if(expected&&!sameIdentity(first,expected))throw Error('Songe installation identity changed during startup');
  const catalog=await read('/v1/models','Songe model catalog is unavailable');
  const upstreamModel=resolveModel(catalog,requested,preferred);
  if(expected?.upstreamModel&&upstreamModel!==expected.upstreamModel)throw Error('Songe public model binding changed during startup');
  const context=contextLimit(catalog,requested,upstreamModel,ceiling)??null;
  if(binding){
    // Missing/redirected version metadata is not evidence of serve-only
    // mode. Never acquire a native lease on an unverifiable learned version.
    const version=await read('/api/state?view=cycle','Songe active version metadata is unavailable');
    verifyBinding(binding,requested,upstreamModel,version,remaining());
  }
  const last=serviceIdentity(await read('/api/state?service=1','Songe service metadata is unavailable'));
  if(!sameIdentity(first,last))throw Error('Songe installation identity changed during startup');
  return {...first,upstreamModel,context};
}
if(require.main===module){
  (async()=>{
    const [action,url,requested,preferred,ceiling,expectedInstallation,expectedVersion,expectedAlias,...bindingArgs]=process.argv.slice(2);
    if(action!=='inspect'||(bindingArgs.length!==0&&bindingArgs.length!==3))throw Error('invalid Songe metadata operation');
    const expected=expectedInstallation?{installationId:expectedInstallation,serviceVersion:expectedVersion,upstreamModel:expectedAlias}:null;
    const binding=bindingArgs.length?{python:bindingArgs[0],config:bindingArgs[1],upstream:bindingArgs[2]}:null;
    process.stdout.write(JSON.stringify(await inspect({url,requested,preferred,ceiling,expected,binding})));
  })().catch(error=>{console.error('Songe: '+error.message);process.exitCode=1;});
}
module.exports={origin,serviceIdentity,inspect};
