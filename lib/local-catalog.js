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
const pairs = value => words(value).map(x => {const i=x.indexOf('='); return [x.slice(0,i),x.slice(i+1)];}).filter(x=>x[0]);
function declaration(env=process.env) {
  const provider=env.LC_PROVIDER;
  if (!PROVIDERS.includes(provider)) throw new Error('invalid local provider');
  if(env.LC_DISABLED==='1')return {provider,disabled:true,ids:[],aliases:[],blocked:[],contexts:[],efforts:[],profiles:[]};
  const registered=['ollama','songe','omlx'].includes(provider)?[]:catalogProfiles(provider,env,env.LC_PROFILE_REVISION||undefined);
  return {provider,primary:env.LC_DEFAULT,ids:[...words(env.LC_MODELS),...registered.map(p=>p.id)],aliases:pairs(env.LC_ALIASES),blocked:words(env.LC_BLOCKED),
    context:positive(env.LC_CONTEXT),output:positive(env.LC_OUTPUT),contexts:pairs(env.LC_CONTEXTS),efforts:pairs(env.LC_EFFORTS),
    profiles:registered.map(({id,contextTokens,maxOutputTokens,effort})=>({id,contextTokens,maxOutputTokens,effort})),
    ...(provider==='songe'?{modelsUrl:env.LC_MODELS_URL,upstreamModel:env.LC_UPSTREAM_MODEL}:provider==='omlx'?{modelsUrl:env.LC_MODELS_URL}:{})};
}
function canonical(d,id) {
  if (d.profiles.some(x=>x.id===id)) return validId(id)?id:null;
  id=d.aliases.find(x=>x[0]===id)?.[1] || id;
  return validId(id) && !d.blocked.includes(id) ? id : null;
}
function rowFor(d,id) {
  const row={id:`${d.provider}/${id}`,provider:d.provider,label:id};
  const profile=d.profiles.find(x=>x.id===id);
  const cap=d.contexts.find(([key])=>key===id || key.endsWith(':') && id.startsWith(key))?.[1];
  const context=profile?positive(profile.contextTokens):positive(cap) || (id===canonical(d,d.primary)?d.context:undefined);
  const output=profile?positive(profile.maxOutputTokens):(id===canonical(d,d.primary)?d.output:undefined);
  const saved=readModelLimits(d.provider,id);
  if(context) row.context_length=saved.context?Math.min(context,saved.context):context;
  else if(saved.context) row.context_length=saved.context;
  if(output) row.max_output_tokens=saved.output?Math.min(output,saved.output):output;
  else if(saved.output)row.max_output_tokens=saved.output;
  if(row.context_length&&row.max_output_tokens)row.max_output_tokens=Math.min(row.context_length,row.max_output_tokens);
  const effort=profile?profile.effort:d.efforts.find(x=>x[0]===id)?.[1];
  if(['low','medium','high','xhigh','max'].includes(effort)) row.effort=effort;
  return row;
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
  const rows=new Map();
  for(const d of declarations.filter(x=>!x.disabled)) for(const raw of d.ids) {const id=canonical(d,raw);if(id) rows.set(`${d.provider}/${id}`,rowFor(d,id));}
  const d=declarations.find(x=>x.provider==='ollama');
  const origin=d.disabled?null:ollamaOrigin(env.OLLAMA_MODELS_URL);
  const deadline=Date.now()+4000;
  let incompleteOllama=!d.disabled && !origin;
  if(origin) {
    const tags=await metadata(origin,'/api/tags',null,deadline);
    incompleteOllama=!Array.isArray(tags?.models) || tags.models.length>2048;
    const installed=Array.isArray(tags?.models)?tags.models.slice(0,2048):[];
    const jobsById=new Map();
    for(const item of installed) {
      const raw=item?.name || item?.model;
      if(!validId(raw)) {incompleteOllama=true;continue;}
      const id=canonical(d,raw);
      if(!id) continue;
      const key=`ollama/${id}`;
      if(!rows.has(key)) rows.set(key,rowFor(d,id));
      // Query the selected canonical identity, never a distinct migration alias.
      jobsById.set(id,{raw:id,row:rows.get(key)});
    }
    // All installed names survive; capability queries have a fixed total budget.
    const jobs=[...jobsById.values()];
    let cursor=0;
    await Promise.all(Array.from({length:4},async()=>{
      while(cursor<Math.min(jobs.length,64) && Date.now()<deadline) {
        const {raw,row}=jobs[cursor++];
        const show=await metadata(origin,'/api/show',{model:raw},deadline);
        if(!show) continue;
        const configured=typeof show.parameters==='string'?show.parameters.match(/^\s*num_ctx\s+(\d+)\s*$/m):null;
        const context=positive(configured?.[1]);
        if(context) row.context_length=row.context_length?Math.min(row.context_length,context):context;
        if(Array.isArray(show.capabilities) && show.capabilities.includes('vision')) row.input_modalities=['text','image'];
        else if(Array.isArray(show.capabilities) && show.capabilities.includes('completion')) row.input_modalities=['text'];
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
  if(!songe.disabled&&parsed.incomplete)incompleteProviders.push('songe');
  for(const item of parsed.rows) {
    const source=songeModels.modelId(item);
    const id=canonical(songe,source===songe.upstreamModel?songe.primary:source);
    if(!id)continue;
    const key='songe/'+id;
    // Multiple public aliases can point at one canonical model. Keep the
    // tightest known bound rather than letting response order widen or erase it.
    const row=rows.get(key)||rowFor(songe,id);
    const context=positive(item.context_length),output=positive(item.max_output_tokens);
    if(context)row.context_length=row.context_length?Math.min(row.context_length,context):context;
    if(output)row.max_output_tokens=row.max_output_tokens?Math.min(row.max_output_tokens,output):output;
    rows.set(key,row);
  }
  const omlx=declarations.find(x=>x.provider==='omlx');
  let omlxUrl;
  try {
    omlxUrl=new URL(omlx.modelsUrl);
    if(omlxUrl.protocol!=='http:' || omlxUrl.hostname!=='127.0.0.1' || !omlxUrl.port || omlxUrl.username || omlxUrl.password || omlxUrl.pathname!=='/v1/models' || omlxUrl.search || omlxUrl.hash)omlxUrl=null;
  } catch {omlxUrl=null;}
  const omlxCatalog=!omlx.disabled && omlxUrl?await metadata(omlxUrl.origin,'/v1/models',null,Date.now()+1200):null;
  if(!omlx.disabled && (!Array.isArray(omlxCatalog?.data) || omlxCatalog.data.length>2048))incompleteProviders.push('omlx');
  for(const item of Array.isArray(omlxCatalog?.data)?omlxCatalog.data.slice(0,2048):[]) {
    if(!validId(item?.id)) {if(!incompleteProviders.includes('omlx'))incompleteProviders.push('omlx');continue;}
    const id=canonical(omlx,item.id);
    if(!id)continue;
    const row=rowFor(omlx,id),context=positive(item.max_model_len || item.context_length),output=positive(item.max_output_tokens);
    if(context)row.context_length=row.context_length?Math.min(row.context_length,context):context;
    if(output)row.max_output_tokens=row.max_output_tokens?Math.min(row.max_output_tokens,output):output;
    rows.set('omlx/'+id,row);
  }
  return {schema:1,version,generatedAt:new Date().toISOString(),models:[...rows.values()],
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
