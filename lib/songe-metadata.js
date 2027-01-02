'use strict';
// Seal the selected public learner to the actual current-user Songe
// process. Every metadata request uses its own connected ownership proof;
// repeated HTTP installation JSON cannot authorize a replacement listener.
const path=require('node:path');
const {parseCatalogJson}=require('./catalog-transport.js');
const {inspectionWindow,runInspection}=require('./process-inspection.js');
const {probeJson}=require('./local-endpoint.js');
const {resolveModel,contextLimit}=require('./songe-models.js');
const {origin,serviceIdentity,sameService,sameProcess,receipt,discover,sameLiveProcess}=require('./songe-endpoint.js');
const MAX_BYTES=2*1024*1024,REQUEST_TIMEOUT_MS=5000;
async function verifyBinding(binding,requested,selected,version,scope){
  // Python only parses our local TOML and a bounded JSON snapshot. Terminate
  // only this exact read-only helper if its existing time budget expires.
  const input=JSON.stringify(version);
  if(Buffer.byteLength(input)>MAX_BYTES||scope.expired())throw Error('Songe binding metadata deadline or byte limit exceeded');
  const result=await runInspection(binding.python,[path.join(__dirname,'songe-binding.py'),binding.config,requested,origin(binding.upstream),selected,'--state-stdin'],
    {input,maxInputBytes:MAX_BYTES,signal:scope.signal,expiresAt:scope.expiresAt,timeoutMs:scope.remaining(REQUEST_TIMEOUT_MS),maxBytes:65536,captureStderr:true});
  if(scope.expired())throw Error('Songe metadata deadline exceeded');
  if(result.error){
    const detail=typeof result.stderr==='string'?result.stderr.trim().slice(0,1024):'';
    throw Error('Songe/Splash binding could not be verified'+(detail?': '+detail:''));
  }
}
async function inspect({url,requested,preferred,ceiling,expected=null,binding=null,signal}){
  const base=origin(url);
  // Keep the original 5s per read and 10s/15s total (without/with binding),
  // including process discovery and the final installation recheck.
  const scope=inspectionWindow({signal,timeoutMs:binding?15000:10000});
  const bounded={signal:scope.signal,expiresAt:scope.expiresAt};
  const current=()=>{if(scope.expired())throw Error('Songe metadata deadline exceeded');};
  try{
    if(expected)expected=receipt(expected,{url:base,model:requested});
    current();
    const endpoint=await discover(base,bounded);current();
    if(expected&&!sameProcess(expected.process,endpoint.process))throw Error('Songe service process identity changed during startup');
    async function read(route,description){
      current();
      try{
        const value=await probeJson(endpoint,route,{...bounded,timeout:scope.remaining(REQUEST_TIMEOUT_MS),maxBytes:MAX_BYTES,
          headers:{Accept:'application/json','User-Agent':'crouter/catalog'},acceptStatus:status=>status>=200&&status<300,decode:parseCatalogJson});
        current();return value;
      }catch(error){throw Error(description+': '+error.message);}
    }
    const first=serviceIdentity(await read('/api/state?service=1','Songe service metadata is unavailable'));
    if(expected&&!sameService(first,expected))throw Error('Songe installation identity changed during startup');
    const catalog=await read('/v1/models','Songe model catalog is unavailable');
    const upstreamModel=resolveModel(catalog,requested,preferred);
    if(expected&&upstreamModel!==expected.upstreamModel)throw Error('Songe public model binding changed during startup');
    const context=contextLimit(catalog,requested,upstreamModel,ceiling)??null;
    if(binding){
      const version=await read('/api/state?view=cycle','Songe active version metadata is unavailable');
      await verifyBinding(binding,requested,upstreamModel,version,scope);
    }
    const last=serviceIdentity(await read('/api/state?service=1','Songe service metadata is unavailable'));
    if(!sameService(first,last)||!await sameLiveProcess(endpoint.process,scope.signal,scope.expiresAt))throw Error('Songe installation identity changed during startup');
    current();
    return receipt({schema:1,url:base,model:requested,...first,upstreamModel,context,process:endpoint.process});
  }finally{scope.close();}
}
if(require.main===module){
  const lifecycle=new AbortController(),stop=()=>lifecycle.abort();
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  (async()=>{
    const [action,url,requested,preferred,ceiling,expectedRaw,...bindingArgs]=process.argv.slice(2);
    if(action!=='inspect'||(bindingArgs.length!==0&&bindingArgs.length!==3))throw Error('invalid Songe metadata operation');
    const expected=expectedRaw?JSON.parse(expectedRaw):null;
    const binding=bindingArgs.length?{python:bindingArgs[0],config:bindingArgs[1],upstream:bindingArgs[2]}:null;
    process.stdout.write(JSON.stringify(await inspect({url,requested,preferred,ceiling,expected,binding,signal:lifecycle.signal})));
  })().catch(error=>{console.error('Songe: '+error.message);process.exitCode=1;}).finally(()=>{process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);});
}
module.exports={origin,serviceIdentity,inspect};
