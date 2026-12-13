#!/usr/bin/env node
'use strict';
// Lifecycle only: native engines and the existing protocol adapter own inference.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),net=require('node:net'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const pos=(n,max=2147483647)=>{if(!/^\d+$/.test(String(n))||!Number.isSafeInteger(Number(n))||Number(n)<1||Number(n)>max)throw Error('invalid local runtime number');
 return Number(n);};
const real=p=>fs.realpathSync(p);
function stamp(pid){try{return execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim()||null;}catch{return null;}}
function state(pid){try{return execFileSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{return '';}}
function alive(p){
 if(!p||!(p.pid>1)||typeof p.stamp!=='string'||stamp(p.pid)!==p.stamp)return false;
 const status=state(p.pid);
 // The child can be reaped between the two ps calls. An empty status
 // cannot prove liveness, nor permit cleanup of an unverified process.
 if(!status){gone(p);return false;}
 return !status.startsWith('Z');
}
function gone(p){if(!p)return;
 try{process.kill(pos(p.pid),0);}
 catch(e){if(e.code==='ESRCH')return;
 throw e;}if(stamp(p.pid)===p.stamp&&state(p.pid).startsWith('Z'))return;
 throw Error('local process identity cannot be verified; existing process left untouched');}
function owned(pid){const born=stamp(pid);
 if(!born)throw Error('local process disappeared');
 return {pid,stamp:born};}
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}
 catch(e){if(e.code==='ENOENT')return null;
 throw e;}}
function write(file,value){const tmp=file+'.'+crypto.randomUUID();
 fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});
 fs.renameSync(tmp,file);}
// Integrity checks are canonical, independent of JSON property order. The
// private record binds its complete plan and spawned ownership before any
// request can prune leases, adopt a server or signal a process.
function canonical(value){if(value===null||typeof value!=='object')return JSON.stringify(value);if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';}
const without=(value,key)=>Object.fromEntries(Object.entries(value).filter(([name])=>name!==key));
const digest=value=>crypto.createHash('sha256').update(canonical(value)).digest('hex');
const modelKey=p=>p.provider+'-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,24);
function writeRecord(file,r){r.recordSeal=digest(without(r,'recordSeal'));write(file,r);}
function validateRecord(r,key,fresh=null){
 const identity=p=>p&&Number.isSafeInteger(p.pid)&&p.pid>1&&typeof p.stamp==='string'&&p.stamp.length>0;
 if(!r||r.schema!==1||r.key!==key||!r.plan||r.plan.schema!==1||typeof r.plan.binding!=='string'||r.plan.binding!==digest(without(r.plan,'binding'))||modelKey(r.plan)!==key||r.recordSeal!==digest(without(r,'recordSeal'))||!identity(r.native)||r.adapter!==null&&!identity(r.adapter)||typeof r.verified!=='boolean'||!Array.isArray(r.leases)||r.leases.some(l=>!l||typeof l.token!=='string'||!l.token||!identity(l.session)))throw Error('local record binding or process identity changed; existing state left untouched');
 if(fresh&&(r.plan.binding!==fresh.binding||canonical(r.plan)!==canonical(fresh)))throw Error('another local profile owns this model runtime');
}
function json(port,route){return new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port,path:route,timeout:1500},res=>{let body='';res.setEncoding('utf8');res.on('data',x=>{body+=x;
 if(body.length>4*1024*1024)req.destroy(Error('oversized native status'));});res.on('end',()=>{try{if(res.statusCode!==200)throw Error('native status unavailable');resolve(JSON.parse(body));}
 catch(e){reject(e);}});res.on('error',reject);});req.on('timeout',()=>req.destroy(Error('native status timeout')));req.on('error',reject);});}
function occupied(port){return new Promise(resolve=>{const s=net.connect({host:'127.0.0.1',port});
 const done=v=>{s.destroy();resolve(v);};s.once('connect',()=>done(true));s.once('error',()=>done(false));s.setTimeout(500,()=>done(true));});}
function executable(value){if(typeof value!=='string'||!value||/[\0\r\n]/.test(value))throw Error('invalid local executable');
 const candidates=path.isAbsolute(value)?[value]:value.includes('/')?[]:(process.env.PATH||'').split(path.delimiter).map(p=>path.join(p,value));
 for(const p of candidates)try{fs.accessSync(p,fs.constants.X_OK);
 if(fs.statSync(p).isFile())return real(p);}catch{}throw Error('local executable is not installed: '+value);}
function plan(value){
 if(!value||value.schema!==1||!['mlx-vlm','llama-cpp','splash','bonsai'].includes(value.provider)||!['mlx-vlm','llama-cpp','splash'].includes(value.backend)||value.provider!=='bonsai'&&value.provider!==value.backend||value.provider==='bonsai'&&value.backend==='splash')throw Error('invalid local backend binding');
 if(typeof value.id!=='string'||!value.id||value.id.length>512||!/^[A-Za-z0-9._:/@\[\]-]+$/.test(value.id)||!path.isAbsolute(value.source)||!/^[a-f0-9]{64}$/.test(value.profileSha256))throw Error('invalid local model binding');
 if(value.backend==='splash'&&value.id.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('Splash public model ID cannot contain empty or relative path segments');
 for(const field of ['draft','mmproj'])if(value[field]&&!path.isAbsolute(value[field]))throw Error('local sources must be absolute');
 const p={...value,source:real(value.source),draft:value.draft?real(value.draft):null,mmproj:value.mmproj?real(value.mmproj):null};
 p.nativePort=pos(p.nativePort,65535);
 p.adapterPort=pos(p.adapterPort,65535);
 if(p.nativePort===p.adapterPort)throw Error('local ports must be distinct');
 if(p.backend==='llama-cpp'?!fs.statSync(p.source).isFile()||path.extname(p.source).toLowerCase()!=='.gguf':p.backend==='mlx-vlm'?!fs.statSync(p.source).isDirectory():!fs.statSync(p.source).isDirectory()&&!fs.statSync(p.source).isFile())throw Error('invalid local model source');
 for(const k of ['contextTokens','maxOutputTokens'])if(p[k]!=null)p[k]=pos(p[k],100000000);
 if(!Array.isArray(p.extraArgs)||p.extraArgs.some(x=>typeof x!=='string'||/[\0\r\n]/.test(x)))throw Error('invalid local tuning arguments');
 const reserved=new Set(['--host','--port','--alias','--model','-m','--model-dir','--draft-model','--model-draft','--spec-draft-model','--mmproj','--api-key','--served-model-name','--announce-served-name','--log-file','--logdir','--log-file-prefix','--api-key-file','--models-dir','--models-preset','--model-url','-mu','-hf','--download','--url','--ssl-key-file','--ssl-cert-file']);
 if(p.extraArgs.some(x=>reserved.has(x.split('=')[0])||x.startsWith('--hf-')||x==='-p'))throw Error('tuning cannot override managed source or listener');
 if(p.draft&&(p.backend==='llama-cpp'?!fs.statSync(p.draft).isFile():!fs.statSync(p.draft).isDirectory()))throw Error('invalid local draft source');
 if(p.mmproj&&(p.backend==='mlx-vlm'||!fs.statSync(p.mmproj).isFile()))throw Error('GGUF projector is not supported by this backend');
 if(p.draft&&p.backend==='llama-cpp'&&!p.extraArgs.some(x=>x==='--spec-type'||x.startsWith('--spec-type=')))throw Error('llama.cpp draft requires explicit per-model --spec-type tuning');
 p.binary=executable(p.backend==='mlx-vlm'?(p.python||'python3'):(p.binary||(p.backend==='splash'?'splash':'llama-server')));
 p.binding=digest(without(p,'binding'));
 return p;
}
// The public API label may use crouter's broader canonical ID syntax.
// Splash's engine ID remains a valid owner/repo[:variant] independently.
function engineId(id){
 const candidate=id.includes('/')?id:'splash/'+id;
 const [repo,variant,...rest]=candidate.split(':');
 const valid=/^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?\/[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9_])?$/.test(repo)&&!repo.includes('--')&&!repo.includes('..')&&!repo.endsWith('.git')&&rest.length===0&&(variant===undefined||/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(variant)&&!variant.includes('..'));
 return valid?candidate:'splash/local-'+crypto.createHash('sha256').update(id).digest('hex').slice(0,24);
}
function nativeArgs(p){let a;
 if(p.backend==='splash'){const native=engineId(p.id);a=['serve',...p.extraArgs,'--model',native,'--model-dir',p.source,'--host','127.0.0.1','--port',String(p.nativePort)];
 if(native!==p.id)a.push('--served-model-name',p.id,'--announce-served-name');}
 else if(p.backend==='mlx-vlm')a=['-m','mlx_vlm.server',...p.extraArgs,'--model',p.source,'--host','127.0.0.1','--port',String(p.nativePort)];
 else a=[...p.extraArgs,'--model',p.source,'--alias',p.id,'--host','127.0.0.1','--port',String(p.nativePort),'--offline'];
 if(p.draft)a.push(p.backend==='llama-cpp'?'--spec-draft-model':'--draft-model',p.draft);
 if(p.mmproj)a.push('--mmproj',p.mmproj);
 return a;
}
function runtimeEnv(){const env={};
 for(const k of ['PATH','HOME','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TMPDIR','TMP','TEMP','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','DYLD_LIBRARY_PATH','DYLD_FALLBACK_LIBRARY_PATH','LD_LIBRARY_PATH','CUDA_VISIBLE_DEVICES'])if(process.env[k]!==undefined)env[k]=process.env[k];
 return {...env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'};}
function start(binary,args,log,env=runtimeEnv()){const fd=fs.openSync(log,'a',0o600);
 let child;
 try{child=spawn(binary,args,{detached:true,stdio:['ignore',fd,fd],env});}
 finally{fs.closeSync(fd);}child.on('error',()=>{});
 if(!child.pid)throw Error('local backend could not start');
 child.unref();
 return owned(child.pid);}
function projector(r){if(!r.plan.mmproj)return true;
 try{const cmd=execFileSync('ps',['-ww','-p',String(r.native.pid),'-o','command='],{encoding:'utf8'});
 const m=cmd.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
 if(!m)return false;
 const meta=read(path.join(m[1],'model.json'));
 return real(meta.model)===r.plan.source&&real(meta.files?.['vision/mmproj.gguf']?.path)===r.plan.mmproj&&real(path.join(m[1],'vision/mmproj.gguf'))===r.plan.mmproj;}catch{return false;}}
const context=n=>Number.isSafeInteger(n)&&n>0?n:null;
async function nativeIdentity(r){if(!alive(r.native))return null;
 const p=r.plan;
 try{
 const models=await json(p.nativePort,'/v1/models');
 let cap=null,instance=null;
 if(p.backend==='splash'){const s=await json(p.nativePort,'/status'),name=engineId(p.id);
 if(!s.ready||s.instance?.pid!==r.native.pid||s.instance?.model!==name||typeof s.instance?.id!=='string'||!s.instance.id||r.instance&&s.instance?.id!==r.instance||real(s.memory_plan?.model?.model_name)!==p.source||!models.data?.some(x=>x.id===p.id)||!projector(r))return null;cap=context(s.maximum_context_tokens);instance=s.instance.id;}
 else if(p.backend==='mlx-vlm'){const h=await json(p.nativePort,'/health');
 if(h.status!=='healthy'||h.model_ready===false||real(h.loaded_model)!==p.source||!models.data?.some(x=>{try{return real(x.id)===p.source;}catch{return false;}}))return null;cap=context(h.effective_context_limit)||context(h.loaded_context_size);}
 else{const h=await json(p.nativePort,'/health'),props=await json(p.nativePort,'/props');
 if(h.status!=='ok'||real(props.model_path)!==p.source||!models.data?.some(x=>x.id===p.id))return null;cap=context(props.default_generation_settings?.n_ctx);}
 return {context:cap,instance};
 }catch{return null;}}
async function adapterIdentity(r){if(r.plan.backend==='splash')return true;
 if(!alive(r.adapter))return false;
 try{const h=await json(r.plan.adapterPort,'/health'),p=r.plan;
 return h.service==='crouter-mlx-anthropic-adapter'&&h.model===p.id&&h.upstream===`127.0.0.1:${p.nativePort}`&&h.upstream_model===(p.backend==='mlx-vlm'?p.source:p.id)&&h.inherit_defaults===true;}catch{return false;}}
async function signalOwned(p){if(!p)return;
 if(!alive(p)){gone(p);return;}process.kill(p.pid,'SIGTERM');
 for(let i=0;i<100&&alive(p);i++)await pause(100);
 if(alive(p))throw Error('local backend is still draining; not forcing termination');}
async function verifyAdapterBeforeDeadNativeCleanup(r){
 gone(r.native);
 if(r.adapter&&alive(r.adapter)&&!await adapterIdentity(r))throw Error('managed local adapter identity changed; existing processes left untouched');
 if(r.adapter&&!alive(r.adapter))gone(r.adapter);
}
async function stop(r,created=false){
 if(!created&&r.verified){
  if(!alive(r.native))await verifyAdapterBeforeDeadNativeCleanup(r);
  else if(!await nativeIdentity(r)||!await adapterIdentity(r))throw Error('managed local model identity changed; existing processes left untouched');
 }
 await signalOwned(r.adapter);
 await signalOwned(r.native);
}
function prune(r){r.leases=(r.leases||[]).filter(l=>{if(alive(l.session))return true;gone(l.session);
 return false;});}
async function lock(dir,cancelled){const final=path.join(dir,'lock'),temp=fs.mkdtempSync(path.join(dir,'.lock-')),owner={...owned(process.pid),token:crypto.randomUUID()};write(path.join(temp,'owner'),owner);
 const until=Date.now()+1100000;
 try{while(true){if(cancelled())throw Error('local session ended while waiting for lifecycle lock');
 try{if(fs.existsSync(final)){const e=Error('lock exists');e.code='EEXIST';
 throw e;}fs.renameSync(temp,final);return()=>{
  if(read(path.join(final,'owner'))?.token!==owner.token)return;
  // Withdraw the whole populated lock atomically before deleting it. A
  // waiter must never observe this lock half removed during normal release.
  const retired=path.join(dir,'.released-'+owner.token);
  fs.renameSync(final,retired);
  fs.rmSync(retired,{recursive:true,force:true});
 };}
 catch(e){if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;
 const previous=read(path.join(final,'owner'));
 if(!previous){
  if(!fs.existsSync(final)||read(path.join(final,'owner')))continue;
  throw Error('unverifiable local lifecycle lock; inspect its private state');
 }
 if(!alive(previous)){
  // The previous helper may have unlocked and exited between reading the
  // owner and checking its process. Only diagnose interruption if that
  // same generation still owns the path; never remove a foreign/stale lock.
  const current=read(path.join(final,'owner'));
  if(current?.token!==previous.token)continue;
  gone(previous);
  throw Error('interrupted local lifecycle lock; inspect its private state before retrying');
 }if(Date.now()>until)throw Error('local lifecycle lock timed out');
 await pause(100);}}}
 finally{fs.rmSync(temp,{recursive:true,force:true});}}
async function input(){let result='';for await(const chunk of process.stdin){result+=chunk;
 if(result.length>65536)throw Error('local plan is too large');}return JSON.parse(result);}
async function main(){const [action,root,...args]=process.argv.slice(2);
 if(!['acquire','release'].includes(action)||!root||!path.isAbsolute(root))throw Error('invalid local lifecycle command');
 let p,key,session;
 if(action==='acquire'){p=plan(await input());key=modelKey(p);session=owned(pos(args[0]));}
 else{key=args[0];
 if(!/^(?:mlx-vlm|llama-cpp|splash|bonsai)-[a-f0-9]{24}$/.test(key)||!args[1])throw Error('invalid local release binding');}
 fs.mkdirSync(root,{recursive:true,mode:0o700});
 const dir=path.join(root,key);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const file=path.join(dir,'server.json');
 let interrupted=false,unlock=()=>{},r,created=false;
 const onSignal=()=>{interrupted=true;};
 process.on('SIGTERM',onSignal);
 process.on('SIGINT',onSignal);
 const cancelled=()=>interrupted||session&&!alive(session);
 try{unlock=await lock(dir,cancelled);r=read(file);
 if(r)validateRecord(r,key,action==='acquire'?p:null);
 if(action==='release'){if(!r?.leases?.some(x=>x.token===args[1]))return;prune(r);
 r.leases=r.leases.filter(x=>x.token!==args[1]);
 if(r.leases.length){writeRecord(file,r);return;}await stop(r);
 fs.rmSync(file,{force:true});return;}
 if(r){if(!alive(r.native)){await verifyAdapterBeforeDeadNativeCleanup(r);
 if(r.adapter)await signalOwned(r.adapter);
 fs.rmSync(file,{force:true});r=null;}
 else{prune(r);
 if(r.verified&&(!await nativeIdentity(r)||!await adapterIdentity(r)))throw Error('managed local model identity cannot be verified');}}
 const deadline=Date.now()+pos(process.env.CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS||900,3600)*1000;
 if(!r){for(const port of p.backend==='splash'?[p.nativePort]:[p.nativePort,p.adapterPort])if(await occupied(port))throw Error(`port ${port} belongs to an unmanaged listener; not replacing it`);r={schema:1,key,plan:p,native:null,adapter:null,instance:null,verified:false,leases:[]};created=true;
 r.native=start(p.binary,nativeArgs(p),path.join(dir,'server.log'));writeRecord(file,r);}
 let native;
 while(!(native=await nativeIdentity(r))){if(cancelled()||!alive(r.native))throw Error('local model startup was interrupted or exited; inspect server.log');
 if(Date.now()>deadline)throw Error('local model startup timed out; inspect server.log');
 await pause(200);}
 if(p.backend!=='splash'&&!r.adapter){if(await occupied(p.adapterPort))throw Error('local adapter port became occupied; existing listener left untouched');
 r.adapter=start(process.execPath,[path.join(__dirname,'anthropic-openai-proxy.mjs')],path.join(dir,'adapter.log'),{...runtimeEnv(),MLX_ALLOW_ANY_MODEL:'0',MLX_INHERIT_DEFAULTS:'1',MLX_HEARTBEAT_INTERVAL_MS:'60000',MLX_PROXY_PORT:String(p.adapterPort),MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(p.nativePort),MLX_MODEL:p.id,MLX_UPSTREAM_MODEL:p.backend==='mlx-vlm'?p.source:p.id});writeRecord(file,r);}
 while(!await adapterIdentity(r)){if(cancelled()||r.adapter&&!alive(r.adapter))throw Error('local adapter startup was interrupted or exited; inspect adapter.log');
 if(Date.now()>deadline)throw Error('local adapter startup timed out');
 await pause(100);}
 if(cancelled())throw Error('local session ended during startup');
 r.verified=true;
 r.instance=native.instance;
 const token=crypto.randomUUID();prune(r);
 r.leases.push({token,session});writeRecord(file,r);
 const cap=native.context===null?(p.contextTokens??null):p.contextTokens==null?native.context:Math.min(native.context,p.contextTokens);
 process.stdout.write(JSON.stringify({key,lease:token,context:cap,url:`http://127.0.0.1:${p.backend==='splash'?p.nativePort:p.adapterPort}`,model:p.id}));
 }
 catch(e){if(created&&r){await stop(r,true);
 fs.rmSync(file,{force:true});}throw e;}
 finally{unlock();
 process.removeListener('SIGTERM',onSignal);
 process.removeListener('SIGINT',onSignal);}}
main().catch(e=>{console.error('Local model: '+e.message);
 process.exitCode=1;});
