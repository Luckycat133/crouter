'use strict';
// Read-only process and endpoint proof ownership. A timer is a wake-up,
// not permission: monotonic elapsed time determines whether evidence can
// be used. A physical child stays owned until its actual close/reap.
const {spawn,execFileSync}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const {createBoundedBuffer}=require('./http-proxy-utils.js');
const MAX_CONCURRENT_INSPECTIONS=4,MAX_LIVE_ADMISSIONS=64;
const MAX_INSPECTION_BYTES=64*1024;
const fail=(code,message)=>Object.assign(Error(message),{code});

// Wall-clock API deadlines are converted once. Nested checks pass the same
// monotonic expiry, so NTP adjustment and delayed timer delivery cannot
// extend a parent proof. A successful handoff clears only its proof timer.
function inspectionWindow({signal,timeoutMs=Infinity,deadline=Infinity,expiresAt}={}){
 const now=performance.now();
 const fromWall=expiresAt===undefined?(deadline===Infinity?Infinity:now+Math.max(0,deadline-Date.now())):expiresAt;
 const end=Math.min(fromWall,now+timeoutMs);
 if(Number.isNaN(end))throw Error('invalid inspection deadline');
 const limit=new AbortController();
 const checking=signal?AbortSignal.any([signal,limit.signal]):limit.signal;
 let timer;
 if(Number.isFinite(end)){
  const remaining=end-performance.now();
  if(remaining<=0)limit.abort();
  else timer=setTimeout(()=>limit.abort(),Math.max(1,Math.ceil(remaining)));
 }
 const expired=()=>Boolean(checking?.aborted||performance.now()>=end);
 const remaining=(cap=Infinity)=>expired()?0:Math.max(0,Math.min(cap,end-performance.now()));
 return {signal:checking,expiresAt:end,deadline,expired,remaining,close:()=>clearTimeout(timer)};
}
function stopError(caller){return caller?.aborted?fail('ERR_INSPECTION_CANCELLED','inspection cancelled'):fail('ERR_INSPECTION_TIMEOUT','inspection timed out');}
function resultError(error){return {error,stdout:'',stderr:''};}
// No shell, no detached/reused PID signal, no inherited credentials in
// diagnostics. On abort explicitly SIGKILL only the exact owned read-only
// helper and settle at close. A failed *normal exit* may have bounded
// stdout, e.g. lsof exit 1 with partial evidence; timeout/abort has none.
function runInspection(binary,args,{signal,timeoutMs,expiresAt,env=process.env,maxBytes=MAX_INSPECTION_BYTES,captureStderr=false,input,maxInputBytes=MAX_INSPECTION_BYTES}={}){
 if(!Number.isFinite(timeoutMs)||timeoutMs<0||!Number.isSafeInteger(maxBytes)||maxBytes<0||!Number.isSafeInteger(maxInputBytes)||maxInputBytes<0)throw Error('invalid process inspection bounds');
 // Read-only helpers may consume an explicitly bounded caller snapshot.
 // Never leave a blocked stdin writer or settle before that child is reaped.
 const hasInput=input!==undefined;
 if(hasInput&&((typeof input!=='string'&&!Buffer.isBuffer(input))||Buffer.byteLength(input)>maxInputBytes))throw Error('invalid process inspection input');

 const scope=inspectionWindow({signal,timeoutMs,expiresAt});
 if(scope.expired()){scope.close();return Promise.resolve(resultError(stopError(signal)));}
 return new Promise(resolve=>{
  const stdout=createBoundedBuffer(maxBytes),stderr=captureStderr?createBoundedBuffer(maxBytes):null;
  let child,done=false,failure=null,inputError=null,inputFinished=!hasInput;
  function finish(code,terminalSignal){
   if(done)return;done=true;scope.signal?.removeEventListener('abort',aborted);scope.close();
   if(!failure&&scope.expired())failure=stopError(signal);
   if(!failure&&code===0&&(!inputFinished||inputError))failure=inputError||fail('ERR_INSPECTION_INPUT','inspection input was not written');
   const error=failure||(code===0?null:Object.assign(Error('inspection exited'),{code,signal:terminalSignal}));
   const output=failure?resultError(error):{error,stdout:stdout.take().toString('utf8'),stderr:stderr?stderr.take().toString('utf8'):''};
   stdout.clear();stderr?.clear();
   // Decoding a bounded transcript itself can consume the final budget.
   resolve(!failure&&scope.expired()?resultError(stopError(signal)):output);
  }
  function terminate(error){
   if(done)return;failure??=error;stdout.clear();stderr?.clear();
   if(child?.pid&&child.exitCode===null&&child.signalCode===null)try{child.kill('SIGKILL');}catch{}
   child?.stdin?.destroy();child?.stdout?.destroy();child?.stderr?.destroy();
  }
  function aborted(){terminate(stopError(signal));}
  function collect(stream,buffer){
   stream.on('data',chunk=>{if(!failure&&!buffer.append(chunk))terminate(fail('ERR_INSPECTION_OUTPUT','inspection output exceeds byte limit'));});
   stream.on('error',terminate);
  }
  try{child=spawn(binary,args,{env,stdio:[hasInput?'pipe':'ignore','pipe',captureStderr?'pipe':'ignore']});}
  catch(error){failure=error;finish();return;}
  collect(child.stdout,stdout);if(stderr)collect(child.stderr,stderr);
  child.once('error',error=>{failure??=error;});
  child.once('close',finish);
  if(hasInput){
   // A helper can reject its own input/configuration before consuming
   // stdin; preserve its bounded normal nonzero-exit diagnostic. A claimed
   // success after an incomplete write is never successful evidence.
   child.stdin.on('error',error=>{inputError=error;});
   child.stdin.once('finish',()=>{inputFinished=true;});
  }
  scope.signal?.addEventListener('abort',aborted,{once:true});if(scope.expired()){aborted();return;}
  if(hasInput)try{child.stdin.end(input);}catch(error){terminate(error);}
 });
}
// Startup/cleanup also has synchronous read-only ps callers. Use the same
// existing ceiling, explicit SIGKILL on the helper only, and no shell.
function runInspectionSync(binary,args,{timeoutMs,expiresAt,env=process.env,maxBytes=MAX_INSPECTION_BYTES}={}){
 if(!Number.isFinite(timeoutMs)||timeoutMs<0||!Number.isSafeInteger(maxBytes)||maxBytes<0)throw Error('invalid process inspection bounds');
 const scope=inspectionWindow({timeoutMs,expiresAt});
 try{
  const remaining=scope.remaining();if(remaining<=0)return resultError(stopError());
  const stdout=execFileSync(binary,args,{env,encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:maxBytes,timeout:Math.max(1,Math.ceil(remaining)),killSignal:'SIGKILL'});
  return scope.expired()?resultError(stopError()):{error:null,stdout,stderr:''};
 }catch(error){return resultError(error);}finally{scope.close();}
}

// Bounded pre-dial admission, shared by unified and both classes of bound
// native adapter. Queued requests own no socket; physical capacity remains
// held until cancelled work actually returns, even when its waiter exits.
function createInspectionAdmission({concurrency=MAX_CONCURRENT_INSPECTIONS,capacity=MAX_LIVE_ADMISSIONS,timeoutMs}={}){
 if(!Number.isSafeInteger(concurrency)||concurrency<1||!Number.isSafeInteger(capacity)||capacity<concurrency||!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw Error('invalid peer admission bounds');
 const queue=[];let active=0,live=0;
 const dispose=value=>value?.peer?.destroy?.();
 function drain(){
  while(active<concurrency&&queue.length){
   const entry=queue.shift();if(entry.done)continue;
   if(performance.now()>=entry.deadline){entry.expire();continue;}
   entry.phase='active';active++;
   Promise.resolve().then(()=>{
    if(!entry.done&&performance.now()>=entry.deadline)entry.expire();
    return entry.signal.aborted?{kind:'unverified'}:entry.operation(entry.signal,entry.deadline);
   }).then(value=>{
    // Promise completion can run before an overdue timer callback; elapsed
    // time itself, not the scheduler's event order, determines the permit.
    if(!entry.done&&performance.now()>=entry.deadline)entry.expire();
    if(entry.done||entry.signal.aborted)dispose(value);
    else entry.finish(value);
   },()=>{if(!entry.done){if(performance.now()>=entry.deadline)entry.expire();else entry.finish({kind:'unverified'});}}).finally(()=>{
    active--;live--;entry.phase='finished';drain();
   });
  }
 }
 function submit(operation,callerSignal){
  if(callerSignal?.aborted)return Promise.resolve({kind:'cancelled'});
  if(live>=capacity)return Promise.resolve({kind:'unverified',reason:'capacity'});
  return new Promise(resolve=>{
   const controller=new AbortController(),deadline=performance.now()+timeoutMs;let timer;
   const entry={phase:'queued',done:false,operation,deadline,signal:controller.signal,expire:()=>abandon({kind:'unverified',reason:'deadline'}),finish(value){
    if(entry.done){dispose(value);return;}
    entry.done=true;clearTimeout(timer);callerSignal?.removeEventListener('abort',cancel);resolve(value);
   }};
   function abandon(value){
    if(entry.done)return;
    controller.abort();
    if(entry.phase==='queued'){
     const index=queue.indexOf(entry);if(index!==-1)queue.splice(index,1);entry.phase='finished';live--;
    }
    entry.finish(value);
    drain();
   }
   function cancel(){abandon({kind:'cancelled'});}
   live++;queue.push(entry);callerSignal?.addEventListener('abort',cancel,{once:true});
   timer=setTimeout(entry.expire,Math.max(1,Math.ceil(deadline-performance.now())));
   if(callerSignal?.aborted)cancel();else drain();
  });
 }
 return {submit,counts:()=>({active,queued:queue.length,live})};
}
module.exports={inspectionWindow,runInspection,runInspectionSync,createInspectionAdmission,MAX_CONCURRENT_INSPECTIONS,MAX_LIVE_ADMISSIONS,MAX_INSPECTION_BYTES};
