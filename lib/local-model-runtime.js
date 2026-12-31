#!/usr/bin/env node
'use strict';
// Lifecycle only: native engines and the existing protocol adapter own inference.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),net=require('node:net'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const pos=(n,max=2147483647)=>{if(!/^\d+$/.test(String(n))||!Number.isSafeInteger(Number(n))||Number(n)<1||Number(n)>max)throw Error('invalid local runtime number');
 return Number(n);};
const real=p=>fs.realpathSync(p);
const {requireCallerParent,pidNumber,identity}=require('./session-process.js');
const {KEY,digest,without,modelKey,phaseOf,read,writeRecord,validateRecord,current,isAlive,liveLeases,
 makeDrain,finishDrain,directory,RegistryLocks,assertPortsAvailable}=require('./local-runtime-registry.js');
// 1.5s is an overall status-probe deadline, not an inactivity timeout that
// an unresponsive native can extend indefinitely by trickling a body.
function json(port,route){
 return new Promise((resolve,reject)=>{
  let request,response,timer,settled=false,bytes=0;const chunks=[];
  const finish=(error,value)=>{
   if(settled)return;settled=true;clearTimeout(timer);
   if(error){response?.destroy();request?.destroy();reject(error);}else resolve(value);
  };
  request=http.get({host:'127.0.0.1',port,path:route},res=>{
   response=res;
   res.on('data',chunk=>{
    bytes+=chunk.length;
    if(bytes>4*1024*1024)return finish(Error('oversized native status'));
    chunks.push(chunk);
   });
   res.on('end',()=>{try{if(res.statusCode!==200)throw Error('native status unavailable');finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(error){finish(error);}});
   res.on('error',finish);res.on('aborted',()=>finish(Error('native status interrupted')));
  });
  request.on('error',finish);timer=setTimeout(()=>finish(Error('native status timeout')),1500);
 });
}
function occupied(port){return new Promise((resolve,reject)=>{
 const socket=net.connect({host:'127.0.0.1',port});
 socket.once('connect',()=>{socket.destroy();resolve(true);});
 socket.once('error',error=>{socket.destroy();if(error.code==='ECONNREFUSED')resolve(false);else reject(Error('cannot verify local listener availability'));});
 socket.setTimeout(500,()=>{socket.destroy();resolve(true);});
});}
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
// Mark the held model/port locks non-recoverable across the small interval
// where a detached child exists but its birth has not been durably recorded.
// A hard crash there must fail closed; a known registered child is recoverable.
async function startRegistered(r,part,binary,args,log,file,locks,env=runtimeEnv()){
 locks.markRecoverable(false);
 locks.unknownChild=true;
 let child;
 try{
  const fd=fs.openSync(log,'a',0o600);
  try{child=spawn(binary,args,{detached:true,stdio:['ignore',fd,fd],env});}
  finally{fs.closeSync(fd);}
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
 }catch(error){
  if(!child?.pid){locks.unknownChild=false;locks.markRecoverable(true);}
  throw Error('local backend could not start: '+error.message);
 }
 // The spawn event confirms launch; the child may still have exited before
 // ps. A live unregistered child is not safe to infer from its port.
 const snapshot=identity(child.pid);
 let processRecord;
 // Even an immediately exited, unreaped child can have a verifiable
 // birth/parent snapshot. Such a record is safe to clean as a dead child.
 if(snapshot&&snapshot.parent===process.pid)processRecord={pid:child.pid,stamp:snapshot.stamp};
 if(!processRecord){
  let exited=child.exitCode!==null||child.signalCode!==null;
  if(!snapshot&&!exited)try{process.kill(child.pid,0);}catch(error){if(error.code==='ESRCH')exited=true;}
  if(exited){locks.unknownChild=false;locks.markRecoverable(true);}
  child.unref();throw Error('local process ownership cannot be verified');
 }
 child.unref();r[part]=processRecord;locks.unknownChild=false;
 writeRecord(file,r);locks.markRecoverable(true);
}
function projector(r){if(!r.plan.mmproj)return true;
 try{const cmd=execFileSync('ps',['-ww','-p',String(r.native.pid),'-o','command='],{encoding:'utf8'});
 const m=cmd.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
 if(!m)return false;
 // Native assembly metadata is not our private registry file. Preserve
 // the existing resolved-source semantics (including native metadata links).
 const meta=JSON.parse(fs.readFileSync(path.join(m[1],'model.json'),'utf8'));
 return real(meta.model)===r.plan.source&&real(meta.files?.['vision/mmproj.gguf']?.path)===r.plan.mmproj&&real(path.join(m[1],'vision/mmproj.gguf'))===r.plan.mmproj;}catch{return false;}}
const context=n=>Number.isSafeInteger(n)&&n>0?n:null;
async function nativeIdentity(r){if(!isAlive(r.native))return null;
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
 return isAlive(r.native)?{context:cap,instance}:null;
 }catch{return null;}}
async function adapterIdentity(r){if(r.plan.backend==='splash')return true;
 if(!isAlive(r.adapter))return false;
 try{const h=await json(r.plan.adapterPort,'/health'),p=r.plan;
 return h.service==='crouter-mlx-anthropic-adapter'&&h.model===p.id&&h.upstream===`127.0.0.1:${p.nativePort}`&&h.upstream_model===(p.backend==='mlx-vlm'?p.source:p.id)&&h.inherit_defaults===true&&isAlive(r.adapter);}catch{return false;}}
// Releasing a ready pair verifies any surviving endpoint, but a dead
// registered adapter must not prevent cleanup of a still-owned native.
async function verifyReady(r){
 const nativeLive=Boolean(current(r.native)),adapterLive=Boolean(r.adapter&&current(r.adapter));
 if(nativeLive&&!await nativeIdentity(r))throw Error('managed local model identity changed; existing processes left untouched');
 if(adapterLive&&!await adapterIdentity(r))throw Error('managed local adapter identity changed; existing processes left untouched');
 return nativeLive&&(r.plan.backend==='splash'||adapterLive);
}
async function beginDrain(file,r,token,trustedStartup=false){
 if(!trustedStartup&&r.verified)await verifyReady(r);
 // Apply the transition before either signal. A retry knows which exact
 // token authorized teardown and does not need HTTP health after shutdown.
 const draining=makeDrain(r,token);writeRecord(file,draining);return draining;
}
async function input(){let result='';for await(const chunk of process.stdin){result+=chunk;
 if(result.length>65536)throw Error('local plan is too large');}return JSON.parse(result);}
const leaseToken=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
async function publish(value){
 // EPIPE or another publication failure must undo only this acquisition.
 // Keep an error listener through process exit; write's callback carries
 // the error to the same cleanup path as startup failure.
 process.stdout.on('error',()=>{});
 await new Promise((resolve,reject)=>process.stdout.write(JSON.stringify(value),error=>error?reject(error):resolve()));
}
async function main(){
 let [action,root,...args]=process.argv.slice(2);
 if(!['acquire','release'].includes(action)||!root||!path.isAbsolute(root))throw Error('invalid local lifecycle command');
 let p,key,session,token;
 if(action==='acquire'){
  const parent=requireCallerParent(pidNumber(args[0]));session={pid:parent.pid,stamp:parent.stamp};
  p=plan(await input());key=modelKey(p);token=args[1]??crypto.randomUUID();
  if(!leaseToken(token)||args.length>2)throw Error('invalid local acquisition binding');
 }else{
  key=args[0];token=args[1];if(!KEY.test(key)||!token||args.length!==2)throw Error('invalid local release binding');
 }
 fs.mkdirSync(root,{recursive:true,mode:0o700});root=real(root);
 const dir=path.join(root,key);directory(dir);const file=path.join(dir,'server.json');
 let interrupted=false,r,created=false,committed=false;
 const onSignal=()=>{interrupted=true;};
 process.on('SIGTERM',onSignal);process.on('SIGINT',onSignal);
 const cancelled=()=>interrupted||Boolean(session&&!isAlive(session));
 const locks=new RegistryLocks(root,cancelled);
 try{
  await locks.acquire(dir);r=read(file);
  if(r)validateRecord(r,key,action==='acquire'?p:null);
  if(action==='release'){
   if(!r)return;
   if(phaseOf(r)==='draining'){
    if(r.drain.token!==token)return;
    await locks.acquirePorts(r.plan);await finishDrain(file,r);return;
   }
   if(phaseOf(r)==='starting'){
    if(r.startup?.token!==token)return;
    await locks.acquirePorts(r.plan);
    r=await beginDrain(file,r,token,true);await finishDrain(file,r);return;
   }
   if(!r.leases.some(x=>x.token===token))return;
   await locks.acquirePorts(r.plan);
   const remaining=liveLeases(r).filter(x=>x.token!==token);
   if(remaining.length){r.leases=remaining;writeRecord(file,r);return;}
   r=await beginDrain(file,r,token);await finishDrain(file,r);return;
  }
  await locks.acquirePorts(p);
  if(cancelled())throw Error('local session ended during startup');
  if(r){
   const phase=phaseOf(r);
   if(phase==='draining'){await finishDrain(file,r);r=null;}
   else if(phase==='starting'){
    // A safely registered incomplete startup has no leases. Recover that
    // exact attempt instead of attaching to a half-initialized pair.
    r=await beginDrain(file,r,null);await finishDrain(file,r);r=null;
   }else{
    const remaining=liveLeases(r);
    if(remaining.some(l=>l.token===token))throw Error('local acquisition token already owns a lease');
    const ready=await verifyReady(r);
    if(!ready){
     if(remaining.length)throw Error('local runtime exited with live leases; release them before restarting');
     r=await beginDrain(file,r,null);await finishDrain(file,r);r=null;
    }else r.leases=remaining;
   }
  }
  // The port lock covers both the idle check and child registration/readiness.
  // Existing private reservations continue to own their ports even if an
  // endpoint is temporarily absent while its live leases are still present.
  assertPortsAvailable(root,p,key);
  if(cancelled())throw Error('local session ended during startup');
  const deadline=Date.now()+pos(process.env.CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS||900,3600)*1000;
  if(!r){
   for(const port of p.backend==='splash'?[p.nativePort]:[p.nativePort,p.adapterPort])
    if(await occupied(port))throw Error(`port ${port} belongs to an unmanaged listener; not replacing it`);
   if(cancelled())throw Error('local session ended during startup');
   r={schema:1,key,plan:p,native:null,adapter:null,instance:null,verified:false,phase:'starting',startup:{token,session},leases:[]};created=true;
   await startRegistered(r,'native',p.binary,nativeArgs(p),path.join(dir,'server.log'),file,locks);
  }
  let native;
  while(!(native=await nativeIdentity(r))){
   if(cancelled()||!isAlive(r.native))throw Error('local model startup was interrupted or exited; inspect server.log');
   if(Date.now()>deadline)throw Error('local model startup timed out; inspect server.log');
   await pause(200);
  }
  if(cancelled())throw Error('local session ended during startup');
  if(p.backend!=='splash'&&!r.adapter){
   if(await occupied(p.adapterPort))throw Error('local adapter port became occupied; existing listener left untouched');
   if(cancelled())throw Error('local session ended during startup');
   await startRegistered(r,'adapter',process.execPath,[path.join(__dirname,'anthropic-openai-proxy.mjs')],path.join(dir,'adapter.log'),file,locks,
    {...runtimeEnv(),MLX_ALLOW_ANY_MODEL:'0',MLX_INHERIT_DEFAULTS:'1',MLX_HEARTBEAT_INTERVAL_MS:'60000',MLX_PROXY_PORT:String(p.adapterPort),MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(p.nativePort),MLX_MODEL:p.id,MLX_UPSTREAM_MODEL:p.backend==='mlx-vlm'?p.source:p.id});
  }
  while(!await adapterIdentity(r)){
   if(cancelled()||r.adapter&&!isAlive(r.adapter)||!isAlive(r.native))throw Error('local adapter startup was interrupted or exited; inspect adapter.log');
   if(Date.now()>deadline)throw Error('local adapter startup timed out');
   await pause(100);
  }
  // The native can exit while its adapter is starting. Do not publish a
  // ready lease unless both endpoints and the caller are still live.
  if(cancelled()||!isAlive(r.native)||r.adapter&&!isAlive(r.adapter))throw Error('local session ended or backend exited during startup');
  r.verified=true;r.phase='ready';delete r.startup;r.instance=native.instance;r.leases=liveLeases(r);
  r.leases.push({token,session});writeRecord(file,r);committed=true;
  if(cancelled())throw Error('local session ended during startup');
  const cap=native.context===null?(p.contextTokens??null):p.contextTokens==null?native.context:Math.min(native.context,p.contextTokens);
  await publish({key,lease:token,context:cap,url:`http://127.0.0.1:${p.backend==='splash'?p.nativePort:p.adapterPort}`,model:p.id});
  if(cancelled())throw Error('local session ended during startup');
 }catch(error){
  if(action==='acquire'&&r&&(created||committed)){
   try{
    if(created&&r.native){
     // Created children have exact birth records even before HTTP readiness.
     r=await beginDrain(file,r,token,true);await finishDrain(file,r);
     if(!locks.unknownChild)locks.markRecoverable(true);
    }else if(created&&!locks.unknownChild)locks.markRecoverable(true);
    else if(committed){
     const remaining=liveLeases(r).filter(l=>l.token!==token);
     if(remaining.length){r.leases=remaining;writeRecord(file,r);}
     else{r=await beginDrain(file,r,token);await finishDrain(file,r);}
    }
   }catch(cleanup){throw Error(error.message+'; cleanup failed: '+cleanup.message);}
  }
  throw error;
 }finally{try{locks.release();}finally{
  process.removeListener('SIGTERM',onSignal);process.removeListener('SIGINT',onSignal);
 }}
}
main().catch(e=>{console.error('Local model: '+e.message);process.exitCode=1;});
