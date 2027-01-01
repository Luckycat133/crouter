'use strict';
// Compatibility for an old checkout's raw public directory array. It has
// no verified scope/entitlement, so it may only serve as an explicitly
// labeled display hint for the unchanged official public binding. Never
// publish it as the current scoped cache or use its caps in a launch plan.
const fs=require('node:fs'),path=require('node:path');
const {snapshot}=require('./credential-registry.js');
const {catalogOptions,scopeKey,usableScope,normalizeModels,parseCatalogJson,catalogBytes,MAX_BYTES}=require('./catalog.js');
const {picker,fit,formatRow}=require('./model-picker.js');
const OLD_TTL_MS=3600000;
const officialScope=scopeKey(catalogOptions({CR_PROVIDER:'openrouter',
  CR_BASE_URL:'https://openrouter.ai/api',CR_MODELS_API_URL:'https://openrouter.ai/api/v1/models',
  CR_MODELS_API_AUTH:'none',CR_MODELS_API_SURFACE:'public'}));
function legacyCatalogHint(options,paths,now=Date.now()){
  try{
    if(!usableScope(options)||scopeKey(options)!==officialScope)return null;
    // Once this checkout has any canonical cache, let normal scope/age/
    // rejection checks decide its usability; never revive the old array.
    try{fs.lstatSync(paths.cache);return null;}catch(error){if(error.code!=='ENOENT')return null;}
    const old=snapshot(path.join(paths.dir,'openrouter-models-cache.json'),MAX_BYTES);
    if(old.bytes===null)return null;
    const age=now-Number(old.stat.mtimeNs/1000000n);
    if(age<0||age>=OLD_TTL_MS)return null;
    const data=parseCatalogJson(old.bytes);
    if(!Array.isArray(data))return null;
    const models=normalizeModels(data).map(model=>({...model,verification:'stale-catalog'}));
    if(!models.length)return null;
    const hint={models,source:'legacy-cache',stale:true};
    catalogBytes(hint); // normalized output obeys the same directory ceiling
    return hint;
  }catch(_){return null;}
}
// Former internal helpers remain compatible for checkout consumers but
// there is only one terminal event/lifecycle implementation.
function fmtContext(len){return len>=1e6?String(Math.round(len/1e6))+'M ctx':len>=1e3?String(Math.round(len/1e3))+'K ctx':len?String(len)+' ctx':'?';}
function truncate(text,width){return fit(text||'',width);}
function renderRow(model,isSelected,isCurrent,width){return formatRow(model,isSelected,width+40,{favorite:{has:()=>isCurrent}});}
async function runOpenRouterTui(models,{getCurrentModel,setModel}){
  const selected=await picker(models,'OpenRouter',getCurrentModel(),'兼容目录 · 权益待验证');
  if(selected)setModel(selected.id,selected.context_length);
}
module.exports={legacyCatalogHint,fmtContext,truncate,renderRow,runOpenRouterTui};
