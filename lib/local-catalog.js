'use strict';
// Public local model identities and explicit settings only. No auth or inference.
const http = require('node:http');
const {catalogProfiles} = require('./local-model-profiles.js');
const {readModelLimits} = require('./model-state.js');
const {safeId} = require('./catalog.js');
const PROVIDERS = ['splash', 'llama-cpp', 'mlx-vlm', 'bonsai', 'ollama', 'songe', 'omlx'];
const words = value => (value || '').trim().split(/\s+/).filter(Boolean);
const validId = id => safeId(id) && !id.startsWith('-');
const positive = value => {
  // Read integer values and decimal settings strings, not coerced JSON containers or booleans.
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 100000000 ? n : undefined;
};
function pairs(value,keepBare=false) {
  const result=[];
  for(const entry of words(value)){
    const separator=entry.indexOf('=');
    // The shell declaration's first-match aliases/efforts treat a bare name
    // as itself. Context overrides skip it. Never slice off its final char.
    if(separator<0){if(keepBare)result.push([entry,entry]);}
    else if(separator>0)result.push([entry.slice(0,separator),entry.slice(separator+1)]);
  }
  return result;
}
function declaration(env=process.env) {
  const provider=env.LC_PROVIDER;
  if (!PROVIDERS.includes(provider)) throw new Error('invalid local provider');
  if(env.LC_DISABLED==='1')return {provider,disabled:true,ids:[],aliases:[],blocked:[],contexts:[],efforts:[],profiles:[]};
  const registered=['ollama','songe','omlx'].includes(provider)?[]:catalogProfiles(provider,env,env.LC_PROFILE_REVISION||undefined);
  return {provider,primary:env.LC_DEFAULT,ids:[...words(env.LC_MODELS),...registered.map(p=>p.id)],aliases:pairs(env.LC_ALIASES,true),blocked:words(env.LC_BLOCKED),
    context:positive(env.LC_CONTEXT),output:positive(env.LC_OUTPUT),contexts:pairs(env.LC_CONTEXTS),efforts:pairs(env.LC_EFFORTS,true),
    profiles:registered.map(({id,contextTokens,maxOutputTokens,effort})=>({id,contextTokens,maxOutputTokens,effort})),
    ...(provider==='songe'?{modelsUrl:env.LC_MODELS_URL,upstreamModel:env.LC_UPSTREAM_MODEL}:provider==='omlx'?{modelsUrl:env.LC_MODELS_URL}:{})};
}
function canonical(d,id) {
  if (d.profiles.some(x=>x.id===id)) return validId(id)?id:null;
  const alias=d.aliases.find(x=>x[0]===id);
  if(alias)id=alias[1];
  return validId(id) && !d.blocked.includes(id) ? id : null;
}
function smaller(current,incoming) {
  const known=positive(incoming);
  return known===undefined?current:current===undefined?known:Math.min(current,known);
}
function mergeBounds(row,context,output) {
  const combinedContext=smaller(row.context_length,context);
  const combinedOutput=smaller(row.max_output_tokens,output);
  if(combinedContext!==undefined)row.context_length=combinedContext;
  if(combinedOutput!==undefined)row.max_output_tokens=combinedContext===undefined
    ?combinedOutput:Math.min(combinedContext,combinedOutput);
}
function rowFor(d,id) {
  const row={id:`${d.provider}/${id}`,provider:d.provider,label:id};
  const profile=d.profiles.find(x=>x.id===id);
  const override=d.contexts.find(([key])=>key===id || key.endsWith(':') && id.startsWith(key));
  const primary=id===canonical(d,d.primary);
  // A present but unparseable exact/prefix setting is not permission to
  // reintroduce the default that the shell declaration replaced.
  const context=profile?positive(profile.contextTokens):override?positive(override[1]):primary?positive(d.context):undefined;
  const output=profile?positive(profile.maxOutputTokens):primary?positive(d.output):undefined;
  mergeBounds(row,context,output);
  const saved=readModelLimits(d.provider,id);
  mergeBounds(row,saved.context,saved.output);
  const effort=profile?profile.effort:d.efforts.find(x=>x[0]===id)?.[1];
  if(['low','medium','high','xhigh','max'].includes(effort)) row.effort=effort;
  return row;
}
const MODALITY_ORDER=['text','image','audio','video'];
function modalityRank(modality){
  const index=MODALITY_ORDER.indexOf(modality);
  return index===-1?MODALITY_ORDER.length:index;
}
function explicitModalities(value){
  if(!Array.isArray(value))return [];
  return [...new Set(value.filter(item=>typeof item==='string'&&item.length>0&&item.length<=512))]
    .sort((a,b)=>modalityRank(a)-modalityRank(b)||(a<b?-1:a>b?1:0));
}
function createProjection(){
  const models=new Map(),modalityConflicts=new Set();
  function ensure(d,id){
    const key=`${d.provider}/${id}`;
    if(!models.has(key))models.set(key,rowFor(d,id));
    return models.get(key);
  }
  function modalities(row,offered){
    const values=explicitModalities(offered);
    if(!values.length||modalityConflicts.has(row.id))return;
    if(!row.input_modalities)row.input_modalities=values;
    else{
      const set=new Set(values),intersection=row.input_modalities.filter(kind=>set.has(kind));
      if(intersection.length)row.input_modalities=intersection;
      else {
        // Multiple public aliases can describe this same canonical model.
        // An unknown modality row cannot undo a known disagreement.
        delete row.input_modalities;
        modalityConflicts.add(row.id);
      }
    }
  }
  function merge(row,context,output,...inputModalities){
    mergeBounds(row,context,output);
    for(const offered of inputModalities)modalities(row,offered);
  }
  return {ensure,merge,models:()=>[...models.values()]};
}
function configuredContext(parameters){
  if(typeof parameters!=='string')return undefined;
  let known;
  for(const line of parameters.split(/\r\n|\n|\r/)){
    const text=line.trim();
    if(!/^num_ctx\b/.test(text))continue;
    const match=/^num_ctx[ \t]+(\d+)$/.exec(text);
    const cap=positive(match?.[1]);
    if(cap===undefined||(known!==undefined&&known!==cap))return undefined;
    known=cap;
  }
  return known;
}
function partialPage(payload) {
  return Boolean(payload&&typeof payload==='object'&&Object.hasOwn(payload,'has_more')&&payload.has_more!==false);
}
function ollamaOrigin(value) {
  try {
    const url=new URL(value || 'http://127.0.0.1:11434/v1/models');
    if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || url.username || url.password || url.search || url.hash || !['/v1/models','/api/tags','/'].includes(url.pathname)) return null;
    return url.origin;
  } catch {return null;}
}
function metadata(origin,endpoint,body,deadline) {
  return new Promise(resolve=>{
    const remaining=Math.min(1200,deadline-Date.now());
    if(remaining<=0) return resolve(null);
    let done=false, size=0, chunks=[];
    const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
    const payload=body?JSON.stringify(body):null;
    const req=http.request(new URL(endpoint,origin),{method:payload?'POST':'GET',agent:false,
      headers:payload?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{}},res=>{
      if(res.statusCode!==200) {res.destroy();finish(null);return;}
      res.on('data',chunk=>{size+=chunk.length;if(size>2*1024*1024){res.destroy();finish(null);}else chunks.push(chunk);});
      res.on('error',()=>finish(null));
      res.on('end',()=>{try{finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{finish(null);}});
    });
    const timer=setTimeout(()=>{req.destroy();finish(null);},remaining);
    req.on('error',()=>finish(null));
    req.end(payload);
  });
}
async function combine(declarations,version,env=process.env) {
  if(declarations.length!==PROVIDERS.length || new Set(declarations.map(x=>x.provider)).size!==PROVIDERS.length || declarations.some(x=>!PROVIDERS.includes(x.provider))) throw new Error('incomplete local provider metadata');
  const projection=createProjection();
  for(const d of declarations.filter(x=>!x.disabled))for(const raw of d.ids){
    const id=canonical(d,raw);if(id)projection.ensure(d,id);
  }
  const d=declarations.find(x=>x.provider==='ollama');
  const origin=d.disabled?null:ollamaOrigin(env.OLLAMA_MODELS_URL);
  const deadline=Date.now()+4000;
  let incompleteOllama=!d.disabled && !origin;
  if(origin) {
    const tags=await metadata(origin,'/api/tags',null,deadline);
    incompleteOllama=!Array.isArray(tags?.models) || tags.models.length>2048 || partialPage(tags);
    const installed=Array.isArray(tags?.models)?tags.models.slice(0,2048):[];
    const jobsById=new Map();
    for(const item of installed) {
      const raw=item?.name || item?.model;
      if(!validId(raw)) {incompleteOllama=true;continue;}
      const id=canonical(d,raw);
      if(!id) continue;
      // Query the selected canonical identity, never a distinct migration alias.
      jobsById.set(id,{raw:id,row:projection.ensure(d,id)});
    }
    // All installed names survive; capability queries have a fixed total budget.
    const jobs=[...jobsById.values()];
    let cursor=0;
    await Promise.all(Array.from({length:4},async()=>{
      while(cursor<Math.min(jobs.length,64) && Date.now()<deadline) {
        const {raw,row}=jobs[cursor++];
        const show=await metadata(origin,'/api/show',{model:raw},deadline);
        if(!show) continue;
        const context=configuredContext(show.parameters);
        const input=Array.isArray(show.capabilities)&&show.capabilities.includes('vision')?['text','image']:
          Array.isArray(show.capabilities)&&show.capabilities.includes('completion')?['text']:[];
        projection.merge(row,context,undefined,input);
      }
    }));
  }
  const incompleteProviders=incompleteOllama?['ollama']:[];
  const songe=declarations.find(x=>x.provider==='songe');
  let songeUrl;
  try {
    const suffix='/v1/models';
    if(typeof songe.modelsUrl==='string'&&songe.modelsUrl.endsWith(suffix))songeUrl=require('./songe-metadata.js').origin(songe.modelsUrl.slice(0,-suffix.length));
  } catch {songeUrl=null;}
  const catalog=!songe.disabled&&songeUrl?await metadata(songeUrl,'/v1/models',null,Date.now()+1200):null;
  const songeModels=require('./songe-models.js'),parsed=songeModels.catalogRows(catalog);
  if(!songe.disabled&&(parsed.incomplete||partialPage(catalog)))incompleteProviders.push('songe');
  for(const item of parsed.rows) {
    const source=songeModels.modelId(item);
    const id=canonical(songe,source===songe.upstreamModel?songe.primary:source);
    if(!id)continue;
    const row=projection.ensure(songe,id);
    projection.merge(row,item.context_length,item.max_output_tokens,item.input_modalities,item.architecture?.input_modalities);
  }
  const omlx=declarations.find(x=>x.provider==='omlx'),omlxModels=require('./omlx-models.js');
  let omlxUrl;
  try {omlxUrl=omlxModels.modelsOrigin(omlx.modelsUrl);} catch {omlxUrl=null;}
  const omlxCatalog=!omlx.disabled&&omlxUrl?await metadata(omlxUrl,'/v1/models',null,Date.now()+1200):null;
  const native=omlxModels.catalogRows(omlxCatalog);
  if(!omlx.disabled&&(native.incomplete||partialPage(omlxCatalog)))incompleteProviders.push('omlx');
  for(const item of native.rows) {
    const id=canonical(omlx,item.id);
    // Human-facing aliases cannot attach a native limit to another ID.
    if(!id||id!==item.id)continue;
    projection.merge(projection.ensure(omlx,id),item.context_length,item.max_output_tokens,item.input_modalities);
  }
  return {schema:1,version,generatedAt:new Date().toISOString(),models:projection.models(),
    ...(incompleteProviders.length?{incompleteProviders}: {})};
}
if(require.main===module) {
  (async()=>{
    if(process.argv[2]==='declaration') console.log(JSON.stringify(declaration()));
    else if(process.argv[2]==='combine') {
      let input='';for await(const chunk of process.stdin) {input+=chunk;if(input.length>4*1024*1024)throw new Error('local metadata too large');}
      console.log(JSON.stringify(await combine(input.trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)),process.argv[3])));
    } else throw new Error('unsupported operation');
  })().catch(error=>{console.error('local-catalog: '+error.message);process.exitCode=1;});
}
module.exports={declaration,combine,ollamaOrigin};
