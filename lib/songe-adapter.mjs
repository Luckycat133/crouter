#!/usr/bin/env node
// Session-owned Songe listener. Reuse the existing Anthropic/OpenAI transport;
// only the listener, exact process registration and private lifecycle live here.
import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import session from './session-process.js';
import catalog from './catalog.js';
import endpoint from './local-endpoint.js';
import service from './songe-endpoint.js';
import inspector from './process-inspection.js';
import proxyCommon from './proxy-common.js';
import {createMlxAdapterServer,resolveMlxConfig} from './anthropic-openai-proxy.mjs';
const {STOP_TIMEOUT_MS,identity,alive,sameBirth,parentAlive,requireCallerParent,requireDirectory,
  atomic,readRecord,makeRecord,checkRecord,missingOrUnverified,registerChild,stopOwned,pause}=session;
const {safeId}=catalog;
const {probeJson}=endpoint;
const {receipt,sameReceipt,sameProcess,bindSongeEndpoint}=service;
const {runInspectionSync}=inspector;
const {configureLongLivedServer}=proxyCommon;
const script=fileURLToPath(import.meta.url),ROLE='adapter',REGISTRATION_CHECKS=20,REGISTRATION_POLL_MS=100,OWNER_POLL_MS=1000;
function binding(model,upstreamModel,portArg,snapshot){
  const port=Number(portArg);
  if(!safeId(model)||!safeId(upstreamModel)||!/^[1-9][0-9]{0,4}$/.test(String(portArg))||!Number.isInteger(port)||port>65535)throw Error('invalid Songe adapter binding');
  const upstreamService=receipt(JSON.parse(snapshot),{url:'http://127.0.0.1:'+port,model,upstreamModel});
  return {model,upstreamModel,upstreamPort:port,upstreamService};
}
function sameRecord(a,b){return a.pid===b.pid&&a.parent===b.parent&&a.stamp===b.stamp&&a.parentStamp===b.parentStamp&&a.role===b.role;}
function registration(directory,parent,optional=false){
  const raw=readRecord(directory,'adapter.json',optional);return raw?checkRecord(raw,ROLE,parent):null;
}
function verifyChild(record,expiresAt){
  const current=identity(record.pid,{expiresAt});
  if(missingOrUnverified(record,current))return false;
  if(!sameBirth(record,current)||current.parent!==record.parent)throw Error('Songe adapter process identity cannot be verified');
  return alive(current);
}
function verifyCommand(record,directory,expiresAt){
  if(!verifyChild(record,expiresAt))return false;
  const result=runInspectionSync('ps',['-ww','-p',String(record.pid),'-o','command='],{env:{...process.env,LC_ALL:'C',LANG:'C'},timeoutMs:STOP_TIMEOUT_MS,expiresAt,maxBytes:1024*1024});
  if(result.error||!result.stdout.includes(path.resolve(script)+' serve '+directory+' '))throw Error('Songe adapter process identity changed; left untouched');
  return true;
}
function verifyPublished(directory,parent,expected){
  const registered=registration(directory,parent);
  const rawOwner=readRecord(directory,'owner.json'),owner=checkRecord(rawOwner,ROLE,parent);
  const frontend=readRecord(directory,'frontend.json'),published=checkRecord(frontend,ROLE,parent);
  if(!sameRecord(registered,owner)||!sameRecord(owner,published)||!verifyCommand(owner,directory))throw Error('Songe adapter ownership cannot be verified');
  const url=new URL(frontend.url);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==frontend.url||
    [rawOwner,frontend].some(r=>r.model!==expected.model||r.upstreamModel!==expected.upstreamModel||r.upstreamPort!==expected.upstreamPort||!sameReceipt(receipt(r.upstreamService),expected.upstreamService)))throw Error('Songe adapter result binding changed');
  return frontend;
}
async function ready(directory,model,upstreamModel,port,snapshot){
  requireDirectory(directory);const parent=requireCallerParent(process.ppid),expected=binding(model,upstreamModel,port,snapshot);
  const frontend=verifyPublished(directory,parent,expected);
  const health=await probeJson({process:frontend,port:Number(new URL(frontend.url).port)},'/health',{timeout:1000,maxBytes:65536});
  if(health?.service!=='crouter-mlx-anthropic-adapter'||health.model!==expected.model||
    health.upstream!==`127.0.0.1:${expected.upstreamPort}`||health.upstream_model!==expected.upstreamModel||
    health.inherit_defaults!==true||health.songe_service_binding?.schema!==1||!sameProcess(health.songe_service_binding.process,expected.upstreamService.process)||!verifyChild(frontend))throw Error('Songe adapter health binding changed');
  process.stdout.write(frontend.url);
}
async function stop(directory){
  requireDirectory(directory);const parent=requireCallerParent(process.ppid),record=registration(directory,parent,true);
  if(!record)return; // no verified child; the parent's cancellation marker is sufficient
  const expiresAt=performance.now()+STOP_TIMEOUT_MS;
  const rawOwner=readRecord(directory,'owner.json',true);
  if(rawOwner){const owner=checkRecord(rawOwner,ROLE,parent);if(!sameRecord(record,owner))throw Error('Songe adapter registration identity changed');verifyCommand(owner,directory,expiresAt);}
  else verifyChild(record,expiresAt);
  try{fs.writeFileSync(path.join(directory,'cancelled'),'',{mode:0o600,flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}
  await stopOwned(record,Infinity,{directChild:true,expiresAt});
}
async function serve(directory,parentArg,model,upstreamModel,port,snapshot){
  requireDirectory(directory);const parent=requireCallerParent(parentArg),owner=makeRecord(identity(process.pid),parent,ROLE),expected=binding(model,upstreamModel,port,snapshot);
  const cancelled=()=>fs.existsSync(path.join(directory,'cancelled'))||!parentAlive(parent.pid,parent.stamp);
  let server,monitor,closing=false;const lifecycle=new AbortController();
  const shutdown=()=>{
    if(closing)return;closing=true;lifecycle.abort();clearInterval(monitor);
    if(server){server.close();server.closeAllConnections();}
  };
  process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
  try{
    let registered;
    for(let n=0;n<REGISTRATION_CHECKS;n++){
      if(closing||cancelled())return;
      registered=registration(directory,parent,true);if(registered)break;
      await pause(REGISTRATION_POLL_MS);
    }
    if(!registered||!sameRecord(registered,owner))throw Error('Songe adapter registration ownership cannot be verified');
    if(closing||cancelled())return;
    // This process has one sealed model. Do not inherit an earlier MLX
    // provider's tuning or its dynamic allow-any-model environment policy.
    for(const key of Object.keys(process.env))if(key.startsWith('MLX_'))delete process.env[key];
    const config={...resolveMlxConfig([],{
      MLX_PROXY_HOST:'127.0.0.1',MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(expected.upstreamPort),
      MLX_MODEL:expected.model,MLX_UPSTREAM_MODEL:expected.upstreamModel,MLX_INHERIT_DEFAULTS:'1',MLX_HEARTBEAT_INTERVAL_MS:'60000',
    }),listenPort:0};
    const upstream=bindSongeEndpoint(expected.upstreamService,config);
    // Metadata belonged to the captured external process. Recheck its real
    // connected peer before recording this private adapter as ready; never
    // adopt a new process between metadata inspection and child startup.
    if(!await upstream.authorize(lifecycle.signal)){
      if(closing||cancelled())return;
      throw Error('Songe service endpoint ownership cannot be verified');
    }
    if(closing||cancelled()){shutdown();return;}
    atomic(path.join(directory,'owner.json'),{...owner,...expected});
    server=configureLongLivedServer(createMlxAdapterServer(config,null,null,upstream),'Songe adapter error',{manageSignals:false});
    await new Promise((resolve,reject)=>{
      const closed=()=>{server.removeListener('error',reject);if(closing)resolve();else reject(Error('Songe adapter closed before readiness'));};
      server.once('error',reject);server.once('close',closed);
      // Reserve the kernel-assigned port in this very server. Never probe
      // port zero, close it, and hope a different process wins the same port.
      server.listen(0,'127.0.0.1',()=>{server.removeListener('close',closed);server.removeListener('error',reject);resolve();});
    });
    if(closing||cancelled()){shutdown();return;}
    // Unexpected listener failure must terminate the owning process too;
    // a live PID must not linger after losing its sole listener.
    server.on('error',()=>shutdown());
    server.on('close',()=>{if(!closing){process.exitCode=1;shutdown();}});
    atomic(path.join(directory,'frontend.json'),{...owner,...expected,url:`http://127.0.0.1:${server.address().port}`});
    monitor=setInterval(()=>{if(cancelled())shutdown();},OWNER_POLL_MS);
  }catch(error){shutdown();throw error;}
}
async function main(){
  const [operation,directory,...args]=process.argv.slice(2);
  if(operation==='register'){registerChild(directory,ROLE,args[0],args[1]);return;}
  if(operation==='serve')return serve(directory,...args);
  if(operation==='ready')return ready(directory,...args);
  if(operation==='stop')return stop(directory);
  throw Error('invalid Songe adapter operation');
}
main().catch(error=>{console.error('Songe adapter: '+error.message);process.exitCode=1;});
