'use strict';
// The native oMLX directory has one exact local origin and one model ID
// namespace. Its live limits are consumed identically by all directories.
const {safeId,positive,normalizeModels}=require('./catalog-models.js');
const MAX_MODELS=2048;
function origin(value) {
  const m=/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
  if(!m||Number(m[1])>65535)throw Error('OMLX_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port');
  return 'http://127.0.0.1:'+m[1];
}
function modelsOrigin(value) {
  if(typeof value!=='string'||!value.endsWith('/v1/models'))throw Error('invalid oMLX model directory');
  return origin(value.slice(0,-'/v1/models'.length));
}
function catalogRows(payload) {
  if(!Array.isArray(payload?.data)||payload.data.length>MAX_MODELS||payload.has_more===true)return {rows:[],incomplete:true};
  let incomplete=false;
  const raw=[];
  for(const item of payload.data){
    if(!item||typeof item!=='object'||Array.isArray(item)||!safeId(item.id)||item.id.startsWith('-')){
      incomplete=true;continue;
    }
    const limits=[item.max_model_len,item.context_length,item.context_window,item.context_size,item.max_input_tokens].map(positive).filter(Boolean);
    const nativeType=typeof item.model_type==='string'?item.model_type.toLowerCase():'';
    const type=['embedding','embeddings','reranking','reranker','rerank'].includes(nativeType)
      ? (nativeType.startsWith('rerank')?'reranking':'embedding') : item.type;
    raw.push({...item,type,context_length:limits.length?Math.min(...limits):null});
  }
  return {rows:normalizeModels(raw),incomplete};
}
module.exports={origin,modelsOrigin,catalogRows};
