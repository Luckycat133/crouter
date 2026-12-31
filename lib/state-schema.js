'use strict';
// Persistent state is data, not provider source or inferred account metadata.
const {safeId,positive}=require('./catalog-models.js');
const PROVIDER=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TARGET=/^(?:app\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MODEL_BYTES=514, RECORD_BYTES=16384, TARGET_BYTES=134, CONTEXT_BYTES=32;
const json=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
function modelText(bytes){
  if(bytes===null)return '';
  const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes).replace(/\r?\n$/,'');
  if(!safeId(value))throw new Error('invalid remembered model');return value;
}
function targetText(bytes){
  if(bytes===null)return '';
  const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if(!value.endsWith('\n')||!TARGET.test(value.slice(0,-1)))throw new Error('invalid selected target');
  return value.slice(0,-1);
}
function contextText(bytes){
  if(bytes===null)return null;
  const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes).replace(/\r?\n$/,'');
  // A missing file means unknown. A present but empty/truncated limit is
  // damage, not permission to silently widen the existing window.
  if(!/^[1-9][0-9]*$/.test(value)||!positive(value))throw new Error('invalid saved context limit');
  return Number(value);
}
function limit(value){
  if(value===null||value===undefined)return null;
  if(typeof value!=='number'||!positive(value))throw new Error('invalid saved model limit');
  return value;
}
function recordIdentity(bytes,provider){
  const value=json(bytes);
  if(!value||typeof value!=='object'||Array.isArray(value)||value.schema_version!==1||value.provider!==provider||!safeId(value.model))throw new Error('invalid saved model record');
  return value;
}
function recordLimits(record){
  if(!Object.hasOwn(record,'context_length')||!Object.hasOwn(record,'max_output_tokens'))throw new Error('saved model limits are incomplete');
  return {context:limit(record.context_length),output:limit(record.max_output_tokens)};
}
function modelRecord(provider,id,context,output,updatedAt=Date.now()){
  if(!PROVIDER.test(provider)||!safeId(id))throw new Error('invalid model selection');
  return {schema_version:1,provider,model:id,context_length:limit(context),max_output_tokens:limit(output),updated_at:updatedAt};
}
function userStateKind(name){
  if(name==='selection')return {kind:'target'};
  let match=/^last-model-(.+)$/.exec(name);if(match&&PROVIDER.test(match[1]))return {kind:'model',provider:match[1]};
  match=/^selection-(.+)\.json$/.exec(name);if(match&&PROVIDER.test(match[1]))return {kind:'record',provider:match[1]};
  match=/^(.+)-context$/.exec(name);if(match&&PROVIDER.test(match[1]))return {kind:'context',provider:match[1]};
  return null;
}
function validateUserState(name,bytes){
  const info=userStateKind(name);if(!info)throw new Error('invalid user state filename');
  switch(info.kind){
    case 'target': if(bytes.length>TARGET_BYTES)break;return targetText(bytes);
    case 'model': if(bytes.length>MODEL_BYTES)break;return modelText(bytes);
    case 'context': if(bytes.length>CONTEXT_BYTES)break;return contextText(bytes);
    case 'record': if(bytes.length>RECORD_BYTES)break;{const record=recordIdentity(bytes,info.provider);recordLimits(record);return record;}
  }
  throw new Error('saved state exceeds size limit');
}
module.exports={PROVIDER,TARGET,MODEL_BYTES,RECORD_BYTES,TARGET_BYTES,CONTEXT_BYTES,json,modelText,targetText,contextText,limit,recordIdentity,recordLimits,modelRecord,userStateKind,validateUserState};
