#!/usr/bin/env node
'use strict';
// Pure local configuration: no model imports, processes, downloads or HTTP.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {TextDecoder} = require('node:util');
const {MAX:MAX_PROFILE_BYTES,canonicalFile,readSnapshot,updateProfile}=require('./local-profile-store.js');
const PROVIDERS = new Set(['mlx-vlm','llama-cpp','splash','bonsai']);
const BACKENDS = new Set(['mlx-vlm','llama-cpp','splash']);
const FIELDS = new Set(['provider','id','source','backend','binary','python','draft','mmproj','nativePort','adapterPort','contextTokens','maxOutputTokens','effort','extraArgs']);
const EFFORTS = new Set(['low','medium','high','xhigh','max']);
const DEFAULT_PORTS = {'mlx-vlm':[8082,11440],'llama-cpp':[8085,11441],splash:[11575,11576],bonsai:[8081,11439]};
const DENIED = new Set(['--','-a','-p','-m','--model','--model-dir','--model-root','--model-name','--model-alias','--alias',
  '--served-model-name','--served-model-names','--announce-served-name','--draft','-md','--model-draft','--draft-model','--spec-draft-model',
  '--mmproj','--host','--port','--listen','--listen-fd','--socket','--unix-socket','--uds',
  '--api-key','--api-key-file','--auth-token','--token','--hf-token','--hf-repo','--hf-file','-hf',
  '--log-file','--log-dir','--logdir','--log-file-prefix','--server-command','--server-command-file','--serve-record',
  '--lora','--lora-scaled','--lora-init-without-apply','--config','--config-file','--settings',
  '--models-dir','--models-preset','--model-url','-mu','--download','--url','--ssl-key-file','--ssl-cert-file',
  '--help','-h','--version','--check']);
const MAX_PROFILES = 4096;
function invalid(message) { throw new Error('Invalid local model configuration: '+message); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function cleanString(value, field) {
  if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) invalid(field+' must be a nonempty single-line string');
  return value;
}
function validId(value) { return typeof value === 'string' && value.length>0 && !value.startsWith('-') && value.length<=512 && /^[A-Za-z0-9._:/@\[\]-]+$/.test(value); }
function integer(value, field, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) invalid(field+' must be a positive integer');
}
function pathTemplate(value, field) {
  cleanString(value,field);
  // Only braced environment references are expanded. All other bytes stay literal.
  if (!path.isAbsolute(value) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}(?:\/|$)/.test(value)) invalid(field+' must be an absolute local path');
  if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(value)) invalid(field+' has an invalid environment reference');
}
function executableTemplate(value,field) {
  cleanString(value,field);
  if (path.isAbsolute(value) || value.startsWith('${')) return pathTemplate(value,field);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._+-]*$/.test(value)) invalid(field+' must be an executable path or program name');
}
function extraArguments(value) {
  if (!Array.isArray(value) || value.length>256) invalid('extraArgs must be a bounded string array');
  for (const argument of value) {
    cleanString(argument,'extraArgs entry');
    if (argument.length>16384 || /[a-z][a-z0-9+.-]*:\/\//i.test(argument)) invalid('extraArgs must not contain URLs or oversized values');
    const flag=argument.split('=',1)[0];
    // argparse permits unique long-option abbreviations by default. Reject
    // their managed prefixes as well as canonical flags, before argv reaches it.
    const managedPrefix=flag.startsWith('--') && [...DENIED].some(known=>known.startsWith('--')&&known.startsWith(flag));
    if (DENIED.has(flag) || managedPrefix || flag.startsWith('--hf-') || /^-(?:a|p|m|md|hf)[^-=]/.test(flag) || /^--(?:api[-_]key|auth[-_]token|server[-_]command)(?:[-_]|$)/i.test(flag)) invalid('extraArgs may not override model identity, source, credentials or transport');
  }
}
function validateProfile(profile) {
  if (!object(profile)) invalid('models entries must be objects');
  if (Object.keys(profile).some(key=>!FIELDS.has(key))) invalid('unknown model profile field');
  if (!PROVIDERS.has(profile.provider) || !validId(profile.id)) invalid('unsupported provider or invalid model ID');
  const backend=profile.backend===undefined?profile.provider:profile.backend;
  if (!BACKENDS.has(backend) || (profile.provider!=='bonsai' && backend!==profile.provider) || (profile.provider==='bonsai' && !['mlx-vlm','llama-cpp'].includes(backend))) invalid('backend must match provider; Bonsai requires an explicit MLX or llama.cpp backend');
  if (profile.id.split('/').some(part=>!part||part==='.'||part==='..')) invalid('public model names cannot contain empty or dot path segments');
  pathTemplate(profile.source,'source');
  for (const field of ['draft','mmproj']) if (profile[field]!==undefined) pathTemplate(profile[field],field);
  for (const field of ['binary','python']) if (profile[field]!==undefined) executableTemplate(profile[field],field);
  for (const field of ['nativePort','adapterPort']) if (profile[field]!==undefined) integer(profile[field],field,65535);
  for (const field of ['contextTokens','maxOutputTokens']) if (profile[field]!==undefined) integer(profile[field],field,100000000);
  if (profile.effort!==undefined && !EFFORTS.has(profile.effort)) invalid('unsupported effort');
  if (profile.extraArgs!==undefined) extraArguments(profile.extraArgs);
  if (backend==='mlx-vlm' && profile.mmproj!==undefined) invalid('MLX-VLM does not use a separate GGUF projector');
  if (backend==='mlx-vlm' && profile.binary!==undefined) invalid('MLX-VLM uses the python field, not binary');
  if (backend!=='mlx-vlm' && profile.python!==undefined) invalid('this backend uses binary, not python');
  if (backend==='llama-cpp' && profile.draft!==undefined && !(profile.extraArgs||[]).some(x=>x==='--spec-type'||x.startsWith('--spec-type='))) invalid('a llama.cpp draft requires explicit per-model --spec-type tuning');
  const [nativePort,adapterPort]=DEFAULT_PORTS[profile.provider];
  if ((profile.nativePort??nativePort)===(profile.adapterPort??adapterPort)) invalid('native and adapter ports must be distinct');
}
function expand(value,env,field) {
  const expanded=value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,(_,name)=>{
    if (typeof env[name]!=='string' || !env[name]) invalid(field+' references an unset environment variable');
    return cleanString(env[name],field+' environment value');
  });
  if (!path.isAbsolute(expanded)) invalid(field+' must resolve to an absolute path');
  return path.normalize(expanded);
}
function configFile(env) {
  if (env.CROUTER_LOCAL_MODELS_FILE) return canonicalFile(expand(env.CROUTER_LOCAL_MODELS_FILE,env,'configuration path'));
  const base=env.XDG_CONFIG_HOME || (env.HOME && path.join(env.HOME,'.config'));
  return canonicalFile(base ? path.join(expand(base,env,'configuration directory'),'crouter','local-models.json') : null);
}
function profileSnapshot(env=process.env,expected){
  const saved=readSnapshot(configFile(env));
  if(expected!==undefined&&(!/^[a-f0-9]{64}$/.test(expected)||saved.revision!==expected))
    invalid('local model configuration changed since catalog selection; retry');
  return {revision:saved.revision,models:parseProfiles(saved.bytes)};
}
function loadProfiles(env=process.env) {
  return profileSnapshot(env).models;
}
function profileRevision(env=process.env,expected){return profileSnapshot(env,expected).revision;}
function parseProfiles(bytes) {
  if (bytes === null) return [];
  let text;
  // Keep real U+FFFD characters, but do not silently replace malformed bytes.
  // Preserve the existing JSON parser behavior for a leading BOM.
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); }
  catch { invalid('profile file is not valid UTF-8'); }
  let document;
  try { document=JSON.parse(text); } catch { invalid('profile file is not valid JSON'); }
  if (!object(document) || document.schema!==1 || !Array.isArray(document.models) || Object.keys(document).some(key=>!['schema','models'].includes(key))) invalid('expected schema 1 and a models array');
  if (document.models.length>MAX_PROFILES) invalid('too many model profiles');
  const ids=new Set();
  for (const profile of document.models) {
    validateProfile(profile);
    const key=profile.provider+'\0'+profile.id;
    if(ids.has(key)) invalid('duplicate provider/model ID');
    ids.add(key);
  }
  return document.models;
}
function listProfiles(provider,env=process.env) {
  if (!PROVIDERS.has(provider)) invalid('unsupported provider');
  return loadProfiles(env).filter(profile=>profile.provider===provider).map(profile=>profile.id);
}
function catalogProfiles(provider,env=process.env,expected) {
  if (!PROVIDERS.has(provider)) invalid('unsupported provider');
  return profileSnapshot(env,expected).models.filter(profile=>profile.provider===provider).map(profile=>{
    const backend=profile.backend??profile.provider;
    const [nativePort,adapterPort]=DEFAULT_PORTS[provider];
    const port=backend==='splash'?(profile.nativePort??nativePort):(profile.adapterPort??adapterPort);
    const context=profile.contextTokens??null,output=profile.maxOutputTokens??null;
    return {id:profile.id,url:`http://127.0.0.1:${port}`,contextTokens:context,
      maxOutputTokens:context!==null&&output!==null?Math.min(context,output):output,effort:profile.effort??null};
  });
}
// Public consumers receive only the selected revision and declared metadata,
// never source paths or backend executable details. A local profile is not
// a remote catalog classification: even a batch-like public ID is explicit.
function selectedProfiles(provider,env=process.env){
  const expected=env.CR_LOCAL_PROFILE_REVISION;
  return expected?catalogProfiles(provider,env,expected):[];
}
function overlayCatalogRows(rows,profiles){
  const profilesById=new Map(profiles.map(p=>[p.id,p]));
  const result=[],seen=new Set();
  const model=p=>({id:p.id,name:'',context_length:p.contextTokens??0,max_output_tokens:p.maxOutputTokens??0,
    pricing:{},supported_parameters:[],input_modalities:[],output_modalities:[],effort_levels:[],
    ...(p.effort===null?{}:{effort:p.effort}),verification:'declared-only'});
  for(const row of rows){
    if(profilesById.has(row.id)){if(!seen.has(row.id))result.push(model(profilesById.get(row.id)));seen.add(row.id);}
    else result.push(row);
  }
  for(const p of profiles)if(!seen.has(p.id))result.push(model(p));
  return result;
}
function localPath(value,env,field,kind) {
  let resolved,stat;
  try { resolved=fs.realpathSync(expand(value,env,field)); stat=fs.statSync(resolved); }
  catch(error) { if (error.message?.startsWith('Invalid local model configuration:')) throw error; invalid(field+' is unavailable'); }
  if (kind==='directory' ? !stat.isDirectory() : kind==='gguf' ? !stat.isFile() || path.extname(resolved).toLowerCase()!=='.gguf' : kind==='file' ? !stat.isFile() : !stat.isFile()&&!stat.isDirectory()) invalid(field+' has an incompatible source type');
  return {resolved,stat:{device:stat.dev,inode:stat.ino,bytes:stat.size,mtimeMs:stat.mtimeMs}};
}
function executable(value,env,field) {
  if (!path.isAbsolute(value) && !value.startsWith('${')) return {value,stat:null};
  const found=localPath(value,env,field,'file');
  try { fs.accessSync(found.resolved,fs.constants.X_OK); } catch { invalid(field+' is not executable'); }
  return {value:found.resolved,stat:found.stat};
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
}
function resolveProfile(provider,id,env=process.env,expected) {
  if (!PROVIDERS.has(provider) || !validId(id)) invalid('unsupported provider or invalid model ID');
  const raw=profileSnapshot(env,expected).models.find(profile=>profile.provider===provider&&profile.id===id);
  if (!raw) return null;
  return resolveEntry(raw,env);
}
function resolveEntry(raw,env) {
  const {provider,id}=raw;
  const backend=raw.backend??raw.provider;
  const source=localPath(raw.source,env,'source',backend==='mlx-vlm'?'directory':backend==='llama-cpp'?'gguf':'either');
  if (backend==='splash' && !fs.statSync(source.resolved).isDirectory() && path.extname(source.resolved).toLowerCase()!=='.gguf') invalid('Splash file sources must be GGUF');
  const draft=raw.draft ? localPath(raw.draft,env,'draft',backend==='llama-cpp'?'gguf':'directory') : null;
  const mmproj=raw.mmproj ? localPath(raw.mmproj,env,'mmproj','gguf') : null;
  const binary=executable(raw.binary||(backend==='splash'?'splash':backend==='mlx-vlm'?'python3':'llama-server'),env,'binary');
  const python=executable(raw.python||'python3',env,'python');
  const [nativePort,adapterPort]=DEFAULT_PORTS[provider];
  const plan={schema:1,provider,backend,id,source:source.resolved,draft:draft?.resolved||null,mmproj:mmproj?.resolved||null,
    binary:binary.value,python:python.value,nativePort:raw.nativePort??nativePort,adapterPort:raw.adapterPort??adapterPort,
    contextTokens:raw.contextTokens??null,maxOutputTokens:raw.maxOutputTokens??null,effort:raw.effort??null,extraArgs:[...(raw.extraArgs||[])]};
  plan.profileSha256=crypto.createHash('sha256').update(JSON.stringify(canonical({plan,files:{source:source.stat,draft:draft?.stat||null,mmproj:mmproj?.stat||null,binary:binary.stat,python:python.stat}}))).digest('hex');
  return plan;
}
function registerProfile(provider,id,options,env=process.env,replace=false) {
  if(typeof replace!=='boolean') invalid('replacement policy must be boolean');
  const candidate={...options,provider,id};
  validateProfile(candidate);
  // Validate the new source before creating any configuration directories or
  // locks. Resolving configuration never starts a backend or downloads files.
  const resolved=resolveEntry(candidate,env);
  const file=configFile(env);
  if (!file) invalid('registration needs HOME or an explicit configuration path');
  return updateProfile(file,original=>{
    const models=parseProfiles(original);
    const index=models.findIndex(profile=>profile.provider===provider&&profile.id===id);
    if(index>=0&&!replace)throw Error('Local model profile already exists; use --replace to replace this exact provider/model');
    if(index>=0)models[index]=candidate;else models.push(candidate);
    if(models.length>MAX_PROFILES)invalid('too many model profiles');
    const data=Buffer.from(JSON.stringify({schema:1,models},null,2)+'\n');
    if(data.length>MAX_PROFILE_BYTES)invalid('profile output exceeds 1 MiB');
    return {data,verify(){
      // The candidate and physical registry directory were selected before
      // taking the lock. A redirected directory alias or changed local
      // source during staging/publication cannot become a success receipt.
      if(configFile(env)!==file)invalid('profile configuration path changed during registration; retry');
      if(resolveEntry(candidate,env).profileSha256!==resolved.profileSha256)invalid('model source changed during registration; retry');
    },result:{provider,id,source:resolved.source,tuning:resolved.extraArgs.length?'custom':'auto',started:false}};
  });
}
function registerArguments(argv) {
  const options={},seen=new Set();let replace=false;
  const fields={'--source':'source','--backend':'backend','--binary':'binary','--python':'python','--draft':'draft','--mmproj':'mmproj',
    '--native-port':'nativePort','--adapter-port':'adapterPort','--context':'contextTokens','--max-output':'maxOutputTokens','--effort':'effort'};
  for(let index=0;index<argv.length;index++) {
    const argument=argv[index],equals=argument.indexOf('=');
    const flag=equals<0?argument:argument.slice(0,equals);
    if(flag==='--replace') {
      if(equals>=0||replace) invalid('duplicate or malformed --replace');replace=true;continue;
    }
    if(flag!=='--arg'&&!Object.hasOwn(fields,flag)) invalid('unknown registration option');
    if(flag!=='--arg'&&seen.has(flag)) invalid('duplicate registration option');
    seen.add(flag);
    const value=equals<0?argv[++index]:argument.slice(equals+1);
    if(value===undefined) invalid('registration option needs a value');
    if(flag==='--arg') {(options.extraArgs??=[]).push(value);continue;}
    const field=fields[flag];
    if(['nativePort','adapterPort','contextTokens','maxOutputTokens'].includes(field)) {
      if(!/^[1-9][0-9]*$/.test(value))invalid('registration token/port values must be positive integers');
      options[field]=Number(value);
    } else options[field]=value;
  }
  return {options,replace};
}
function main(argv) {
  const [command,provider,id]=argv;
  if(command==='register'&&argv.length>=3) {const parsed=registerArguments(argv.slice(3));process.stdout.write(JSON.stringify(registerProfile(provider,id,parsed.options,process.env,parsed.replace)));return;}
  if(command==='list'&&argv.length===2) { process.stdout.write(listProfiles(provider).join('\n')); return; }
  if(command==='catalog'&&argv.length===2) { process.stdout.write(JSON.stringify(catalogProfiles(provider))); return; }
  if(command==='snapshot'&&argv.length===2){
    if(!PROVIDERS.has(provider))invalid('unsupported provider');
    const saved=profileSnapshot(process.env);
    process.stdout.write(saved.revision+'\t'+saved.models.filter(p=>p.provider===provider).map(p=>p.id).join(' '));return;
  }
  if(command==='revision'&&argv.length===1){process.stdout.write(profileRevision());return;}
  if(command==='path'&&argv.length===1){process.stdout.write(configFile(process.env)||'');return;}
  if(command==='resolve'&&(argv.length===3||argv.length===4)){
    const plan=resolveProfile(provider,id,process.env,argv[3]);if(!plan){process.exitCode=3;return;}process.stdout.write(JSON.stringify(plan));return;
  }
  throw new Error('usage: local-model-profiles.js list PROVIDER | catalog PROVIDER | resolve PROVIDER MODEL | register PROVIDER MODEL --source PATH [options]');
}
module.exports={loadProfiles,listProfiles,catalogProfiles,resolveProfile,registerProfile,profileRevision,selectedProfiles,overlayCatalogRows};
if(require.main===module) { try { main(process.argv.slice(2)); } catch(error) { console.error(error.message);process.exitCode=1; } }
