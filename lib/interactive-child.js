'use strict';
// One foreground operation owns its child and all listeners. Captured
// read-only inventory operations use their own process group, so aborting a
// stuck status helper also closes its pipes; real interactive launches keep
// their existing terminal and cooperative provider cleanup contracts.
const {spawn}=require('node:child_process');
const {constants}=require('node:os');
const MAX_CAPTURE_BYTES=8*1024*1024, CAPTURE_TIMEOUT_MS=120000, CANCEL_GRACE_MS=1500;
const signals=['SIGINT','SIGTERM','SIGHUP'];
const statusCode=(code,signal)=>code??(128+(constants.signals[signal]||1));
class OperationError extends Error {
  constructor(kind,message){super(message);this.name='OperationError';this.kind=kind;}
}
function runOperation(file,args,{env=process.env,capture=false,signal,
  maxBytes=MAX_CAPTURE_BYTES,timeoutMs=CAPTURE_TIMEOUT_MS}={}){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(new OperationError('cancelled','operation cancelled'));
    const group=capture&&process.platform!=='win32';
    let child,finished=false,reason=null,timeout,forceTimer,bytes=0,chunks=[];
    let requestedSignal;
    const forwards=new Map();
    function send(sig){
      if(finished||!child?.pid)return;
      try{
        if(group)process.kill(-child.pid,sig);
        else if(child.exitCode===null&&child.signalCode===null)child.kill(sig);
      }catch(error){if(error.code!=='ESRCH')reason=reason||new OperationError('child','operation could not be stopped');}
    }
    function stop(error,sig='SIGTERM'){
      if(finished||reason)return;
      reason=error;requestedSignal=sig;chunks=[];bytes=0;
      send(sig);
      if(capture){
        forceTimer=setTimeout(()=>{
          // Only the dedicated, read-only capture group may be escalated.
          // Unbounded descendant pipes must never hold the menu hostage.
          send('SIGKILL');
          child.stdout?.destroy();child.stderr?.destroy();
        },CANCEL_GRACE_MS);
      }
    }
    function abort(){stop(new OperationError('cancelled','operation cancelled'));}
    function cleanup(){
      clearTimeout(timeout);clearTimeout(forceTimer);
      signal?.removeEventListener('abort',abort);
      for(const [sig,handler] of forwards)process.removeListener(sig,handler);
    }
    function finish(error,result){
      if(finished)return;finished=true;cleanup();
      if(error)reject(error);else resolve(result);
    }
    try{
      child=spawn(file,args,{env,detached:group,stdio:capture?['ignore','pipe','pipe']:'inherit'});
    }catch(error){return finish(error);}
    child.once('error',()=>finish(new OperationError('child','operation could not be started')));
    child.once('close',(code,sig)=>{
      if(reason&&capture)return finish(reason);
      const killed=sig||requestedSignal||null;
      if(reason&&!capture)return finish(null,{code:statusCode(code===0?null:code,killed),signal:killed,cancelled:true});
      if(!capture)return finish(null,{code:statusCode(code,sig),signal:sig});
      try{finish(null,{code:statusCode(code,sig),signal:sig,
        stdout:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks,bytes))});}
      catch(_){finish(new OperationError('output','invalid operation output'));}
    });
    if(capture){
      child.stdout.on('data',chunk=>{
        if(reason||finished)return;
        if(bytes+chunk.length>maxBytes){
          stop(new OperationError('limit','operation output exceeds its limit'));return;
        }
        chunks.push(chunk);bytes+=chunk.length;
      });
      child.stdout.on('error',()=>stop(new OperationError('output','operation output interrupted')));
      // Never retain or print arbitrary provider/credential diagnostic bytes.
      child.stderr.resume();
      child.stderr.on('error',()=>stop(new OperationError('output','operation output interrupted')));
      timeout=setTimeout(()=>stop(new OperationError('timeout','operation deadline exceeded')),timeoutMs);
    }
    for(const sig of signals){
      const handler=()=>stop(new OperationError('cancelled','operation cancelled'),sig);
      forwards.set(sig,handler);process.on(sig,handler);
    }
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
  });
}
module.exports={runOperation,OperationError,MAX_CAPTURE_BYTES,CAPTURE_TIMEOUT_MS};
