#!/usr/bin/env node
'use strict';
// Session-owned native transport wait gate for direct local and Splash launches.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {createRequestScope, pipeUpstreamResponse, createBoundedBuffer} = require('./proxy-common.js');
const {
  STOP_TIMEOUT_MS, POLL_MS, pidNumber, identity, alive:processAlive, sameBirth, makeRecord, checkRecord, requireDirectory,
  requireCallerParent, verifyWorker, verifyWorkerForBootstrap, workerAlive,
  parentAlive, registerChild, gateRegistered, atomic, readRecord, stopOwned, stopSession, pause,
} = require('./session-process.js');
const helper = path.join(__dirname, 'splash-runtime.js');
const MAX_PENDING_REQUESTS = 64;
const TRANSPORT_TIMEOUT_MS = 1800000;
const OWNER_POLL_MS = 1000;
const SPLASH_GRACE_MS = 250;

function positive(value, max = 2147483647) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) throw new Error('invalid Splash session setting');
  return Number(value);
}
function command(args) {
  const child = spawn(process.execPath, [helper, ...args], {stdio:['ignore','pipe','pipe']});
  const result = new Promise((resolve, reject) => {
    const stdout = createBoundedBuffer(65536);
    let stderr = '', oversized = false;
    child.stdout.on('data', chunk => {
      if (!oversized && !stdout.append(chunk)) { oversized = true; stdout.clear(); child.kill('SIGTERM'); }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0 || oversized) reject(new Error(stderr.trim() || 'Splash lifecycle helper failed'));
      else resolve(stdout.take().toString('utf8'));
    });
  });
  return {child, result};
}
function leaseToken(token) {return typeof token==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(token);}
function markLeaseReleased(directory,claim) {
  const filename=path.join(directory,'lease-released.json');
  try{atomic(filename,{token:claim.token});}
  catch(error){if(readRecord(directory,'lease-released.json',true)?.token!==claim.token)throw error;}
}
async function releaseClaim(directory,kind,state) {
  requireDirectory(directory);
  const parent=requireCallerParent(process.ppid),claim=readRecord(directory,'lease.json',true);
  if(!claim)return;
  const owner=readRecord(directory,'owner.json',true),gate=readRecord(directory,'gate.json',true);
  if(!leaseToken(claim.token)||claim.kind!==kind||claim.state!==state||!owner||!gate||
    owner.role!=='gate'||gate.role!=='gate'||!Number.isSafeInteger(owner.pid)||owner.pid<=1||owner.pid>2147483647||typeof owner.stamp!=='string'||!owner.stamp||owner.pid===parent.pid||owner.parent!==parent.pid||gate.parent!==parent.pid||
    owner.parentStamp!==parent.stamp||gate.parentStamp!==parent.stamp||
    owner.pid!==gate.pid||owner.stamp!==gate.stamp||claim.gatePid!==owner.pid||claim.gateStamp!==owner.stamp)
    throw Error('Splash lease claim ownership cannot be verified');
  const released=readRecord(directory,'lease-released.json',true);
  if(released){if(released.token!==claim.token)throw Error('Splash released claim identity changed');return;}
  // This is a parent-side fallback after stop, not authority to release a
  // still-running gate's native session. A reused/unverifiable PID is not proof.
  const live=identity(owner.pid);
  if(live&&(live.stamp!==owner.stamp||!live.state.startsWith('Z')))throw Error('Splash gate has not verifiably exited; preserving its lease');
  if(!live){
    let gone=false;try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')gone=true;else throw error;}
    if(!gone)throw Error('Splash gate identity cannot be verified; preserving its lease');
  }
  await command(['release',kind,state,claim.token]).result;
  markLeaseReleased(directory,claim);
}
function fail(res, message, status = 503) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {'content-type':'application/json', 'connection':'close'});
  res.end(JSON.stringify({type:'error', error:{type:'api_error', message}}));
}
function sources(kind, args) {
  const [model, target, draft, port, cap, session, binary, wait, mmproj] = args;
  const models = {inkling:['inkling-2-mini','local/inkling2-mini-nvfp4'], qwen36:['hauhau/qwen3.6-35b-a3b','local/qwen36-vision'], qwen38:['splash/qwen3.8-27b'], 'qwen38-huihui':['splash-huihui/qwen3.8-27b'], 'inkling-unbound':['inkling-2-mini-unbound-v3'], qwen4:['splash/qwen4-35b-a3b']};
  if (!models[kind]?.includes(model) || !binary) throw new Error('invalid Splash session model');
  const targetStat = fs.statSync(target);
  const isGgufTarget = targetStat.isFile() && path.extname(target).toLowerCase() === '.gguf';
  const supportsGguf = kind === 'inkling-unbound' || kind === 'qwen4';
  if (!fs.statSync(draft).isDirectory() || (kind === 'inkling-unbound' ? !isGgufTarget : (supportsGguf ? !isGgufTarget && !targetStat.isDirectory() : !targetStat.isDirectory()))) throw new Error('invalid local Splash model or draft source');
  if (kind === 'inkling-unbound' ? !mmproj || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf' : (mmproj ? (!isGgufTarget || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf') : false)) throw new Error('invalid Splash projector binding');
  positive(port,65535); positive(cap,1048576); positive(session); positive(wait,3600);
  return {cap:Number(cap), session:Number(session), model, port:Number(port)};
}
function localSettings(directory, workerArg, sessionArg, urlArg, contextArg, model, endpointMode = 'fixed') {
  const worker = pidNumber(workerArg), session = pidNumber(sessionArg);
  const cap = contextArg === '' ? null : positive(contextArg, 2147483647);
  const url = new URL(urlArg);
  if (!['fixed','songe-dynamic'].includes(endpointMode)) throw new Error('invalid local session endpoint mode');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== urlArg ||
      typeof model !== 'string' || !model || model.length>512 || !/^[A-Za-z0-9._:/@\[\]-]+$/.test(model)) throw new Error('invalid local session binding');
  const parent = requireCallerParent(session);
  const workerRecord = verifyWorker(directory, parent, worker);
  return {workerRecord, session, cap, model, url:urlArg, port:Number(url.port), local:true,dynamicEndpoint:endpointMode==='songe-dynamic'};
}
function songeAdapterAlive(record,worker) {
  if(!record)return false;
  const current=identity(record.pid);
  return processAlive(current)&&sameBirth(record,current)&&current.parent===worker.pid;
}
async function waitBackend(directory, settings, stopped) {
  while (!stopped()) {
    if (fs.existsSync(path.join(directory,'failed'))) throw new Error('local startup hook failed');
    if (!workerAlive(settings.workerRecord)) throw new Error('local startup worker exited');
    try {
      const file = path.join(directory,'backend.json');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 65536) throw new Error('invalid or too large local startup record');
      const result = JSON.parse(fs.readFileSync(file,'utf8'));
      if (result.context !== null) {
        if (typeof result.context !== 'number') throw new Error('invalid local startup context');
        positive(result.context);
      }
      if (settings.dynamicEndpoint) {
        const url=new URL(result.url);
        if(result.service!=='songe'||url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==result.url)throw new Error('invalid Songe startup endpoint');
        const adapter=checkRecord(result.adapter||{},'adapter',{pid:settings.workerRecord.pid,stamp:settings.workerRecord.stamp});
        if(result.adapter.url!==result.url||result.adapter.model!==result.model||!songeAdapterAlive(adapter,settings.workerRecord))throw new Error('invalid Songe startup adapter ownership');
        result.adapter=adapter;
      }
      if ((!settings.dynamicEndpoint && result.url !== settings.url) || result.model !== settings.model ||
          (result.context !== null && settings.cap !== null && result.context > settings.cap)) throw new Error('invalid local startup result');
      return result;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await pause(POLL_MS);
  }
  throw new Error('local session stopped while loading');
}

async function serve(directory, kind, state, args, settings) {
  requireDirectory(directory);
  if (!settings && !path.isAbsolute(state)) throw new Error('invalid Splash session directory');
  settings = settings || sources(kind,args);
  const parent = requireCallerParent(settings.session);
  const isCancelled = () => fs.existsSync(path.join(directory,'cancelled'));
  if (isCancelled()) return;
  if (settings.workerRecord && settings.workerRecord.parentStamp !== parent.stamp) throw new Error('local startup worker ownership cannot be verified');
  const owner = makeRecord(identity(process.pid),parent,'gate');
  let closing = false, ownsSession = false, published = false, leaseClaim = null, launchedContext, actual = null, startupError = null;
  const label = settings.local ? 'Local model' : 'Splash';
  const clients = new Set(), pending = new Set();
  let server, acquiring, ready, monitor, shutdownPromise;
  const startupMessage = settings.local ?
    'The local provider could not start. Inspect this session startup.log and gate.log, and the provider native log before retrying.' :
    'Splash could not load the selected model. Inspect its server.log, then re-enter crouter splash.';
  let failureMessage = startupMessage;
  function mark(name) { try { fs.writeFileSync(path.join(directory,name),'', {mode:0o600}); } catch {} }
  function failEntry(entry,message,status) {
    if (entry.scope.stopped()) return;
    // Immediately release the individual upload/response transport and queue
    // slot, then deliver a local error only if no native response was committed.
    entry.scope.cancel();
    fail(entry.res,message,status);
  }
  function backendAlive() {
    return workerAlive(settings.workerRecord)&&(!settings.dynamicEndpoint||!actual||songeAdapterAlive(actual.adapter,settings.workerRecord));
  }
  function invalidateWorker() {
    if (startupError || closing) return;
    const adapterLost=settings.dynamicEndpoint&&workerAlive(settings.workerRecord);
    startupError = new Error(adapterLost?'Songe adapter exited after readiness':'local startup worker exited after readiness');
    failureMessage = adapterLost?'The Songe adapter exited; the selected backend is no longer verified. Re-enter crouter.':'The local startup worker exited; the selected backend is no longer verified. Re-enter crouter.';
    mark('startup-failed');
    console.error('Local provider: '+startupError.message);
    for (const entry of clients) failEntry(entry,failureMessage);
  }
  function forward(entry) {
    const {req,res,scope} = entry;
    if (scope.stopped() || closing) return;
    if (isCancelled() || !parentAlive(settings.session,owner.parentStamp)) { stop(); return; }
    // A native listener on a recycled port is not this session's verified
    // backend once the worker that established its identity has exited.
    if (settings.local && !backendAlive()) { invalidateWorker(); return; }
    const backend = actual;
    if (settings.local && backend.context !== null && launchedContext !== null && backend.context < launchedContext) {
      return failEntry(entry,'The local provider context is smaller than this client window; start with CROUTER_LOCAL_WAIT_FOR_READY=1 to use synchronous readiness. Input was not sent or truncated.');
    }
    if (backend.context !== null && launchedContext !== null && backend.context < launchedContext) {
      return failEntry(entry,`Splash automatically selected ${backend.context} context tokens, below this client's ${launchedContext}. Run SPLASH_WAIT_FOR_READY=1 crouter splash --model ${settings.model} to launch with its actual window; input was not sent or truncated.`);
    }
    const backendPort=settings.dynamicEndpoint?Number(new URL(backend.url).port):settings.port;
    let receivedHeaders = false;
    try {
      const outgoing = http.request({host:'127.0.0.1',port:backendPort,method:req.method,path:req.url,
        headers:{...req.headers,host:`127.0.0.1:${backendPort}`},timeout:TRANSPORT_TIMEOUT_MS,signal:scope.signal}, response => {
        receivedHeaders = true;
        if (scope.trackResponse(response)) pipeUpstreamResponse(response,res,scope);
      });
      entry.outgoing = outgoing;
      outgoing.on('timeout', () => outgoing.destroy(new Error(`native ${label} transport timeout`)));
      outgoing.on('error', () => {
        if (!receivedHeaders) failEntry(entry,`The native ${label} connection ended; the request was not replayed.`,502);
      });
      if (scope.trackRequest(outgoing)) req.pipe(outgoing); // native upload backpressure, no body buffering
    } catch { failEntry(entry,`The native ${label} connection ended; the request was not replayed.`,502); }
  }
  function drainPending() {
    if (!published || closing || (!actual && !startupError)) return;
    for (const entry of pending) {
      pending.delete(entry);
      if (entry.scope.stopped()) continue;
      if (startupError) failEntry(entry,failureMessage);
      else forward(entry);
    }
  }
  function handle(req,res) {
    req.pause();
    const scope = createRequestScope(req,res);
    if (scope.stopped()) return;
    if (closing) return fail(res,`${label} session is closing.`);
    if (clients.size >= MAX_PENDING_REQUESTS) return fail(res,`${label} is loading and its session request queue is full.`,429);
    const entry = {req,res,scope,outgoing:null};
    clients.add(entry); pending.add(entry);
    scope.signal.addEventListener('abort',()=>{
      pending.delete(entry); clients.delete(entry);
      if (entry.outgoing) req.unpipe(entry.outgoing);
    },{once:true});
    // One shared readiness transition drains a bounded set, rather than
    // attaching an unremovable await/then callback per cancelled request.
    drainPending();
  }
  function startupFailed(error) {
    if (!closing) {
      startupError = error; mark('startup-failed');
      console.error(`${settings.local?'Local provider':'Splash'}: ${error.message}`);
      drainPending();
    }
    throw error;
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    shutdownPromise = (async () => {
      clearInterval(monitor);
      // No owner publication means no claim over the registered worker or
      // lease. A rejected duplicate must not run another gate's cleanup.
      if (!ownsSession) return;
      server?.close();
      for (const entry of clients) failEntry(entry,`${label} session closed before this request completed.`);
      server?.closeAllConnections();
      // These exact records/children own startup; never stop another session.
      if (settings.local) await stopOwned(settings.workerRecord,Date.now()+STOP_TIMEOUT_MS);
      else if (acquiring && acquiring.child.exitCode === null && acquiring.child.signalCode === null) acquiring.child.kill('SIGTERM');
      if (ready) await ready.catch(()=>{});
      if (leaseClaim) {
        await command(['release',kind,state,leaseClaim.token]).result;
        markLeaseReleased(directory,leaseClaim);
      }
    })();
    return shutdownPromise;
  }
  function stop() {
    shutdown().catch(error=>{if(ownsSession)mark('cleanup-failed');console.error(label+' cleanup: '+error.message);process.exitCode=1;});
  }
  // Publish authority only after TERM/INT cleanup handlers exist. A parent
  // stopping before this point can use its separately registered child record.
  process.on('SIGTERM',stop); process.on('SIGINT',stop);
  try {
    let registrationChecks = 0;
    while (!gateRegistered(directory,owner)) {
      if (closing || isCancelled() || !parentAlive(settings.session,owner.parentStamp)) { await shutdown();return; }
      if (++registrationChecks >= 200) throw new Error('session gate registration timed out');
      await pause(POLL_MS);
    }
    if (closing || isCancelled() || !parentAlive(settings.session,owner.parentStamp)) { await shutdown();return; }
    atomic(path.join(directory,'owner.json'),owner);
    ownsSession = true;
    server = http.createServer(handle);
    server.requestTimeout = TRANSPORT_TIMEOUT_MS; server.headersTimeout = TRANSPORT_TIMEOUT_MS;
    await new Promise((resolve,reject)=>{
      const closed=()=>{server.removeListener('error',reject);if(closing)resolve();else reject(new Error('session listener closed before readiness'));};
      server.once('error',reject);server.once('close',closed);
      server.listen(0,'127.0.0.1',()=>{server.removeListener('close',closed);server.removeListener('error',reject);resolve();});
    });
    if (closing) { await shutdown(); return; }
    server.on('error',error=>{console.error(label+' listener: '+error.message);mark('startup-failed');stop();});
    if (isCancelled() || !parentAlive(settings.session,owner.parentStamp)) { await shutdown(); return; }
    if (settings.local) ready = waitBackend(directory,settings,()=>closing);
    else {
      // The gate (not the original shell PID) owns its direct child.
      // Persist the exact claim before acquisition; cleanup does not depend
      // on the helper successfully returning a complete result.
      const claim={token:crypto.randomUUID(),kind,state,gatePid:owner.pid,gateStamp:owner.stamp};
      atomic(path.join(directory,'lease.json'),claim);leaseClaim=claim;
      const acquisitionArgs=[...args];acquisitionArgs[5]=String(process.pid);
      acquiring = command(['acquire',kind,state,...acquisitionArgs,'--lease-token',leaseClaim.token,'--cancel-file',path.join(directory,'cancelled')]);
      ready = acquiring.result.then(output=>{
        const result=JSON.parse(output);
        positive(result.context,1048576);
        if (!Number.isSafeInteger(result.context) || result.context > settings.cap || result.model !== settings.model || result.url !== `http://127.0.0.1:${settings.port}` || result.lease !== leaseClaim.token) throw new Error('invalid Splash lifecycle result');
        return result;
      });
    }
    ready = ready.then(result=>{actual=result;drainPending();return result;},startupFailed);
    ready.catch(()=>{}); // observe even without a client
    monitor = setInterval(()=>{
      if (isCancelled() || !parentAlive(settings.session,owner.parentStamp)) stop();
      else if(settings.local&&actual&&!backendAlive()) invalidateWorker();
    },OWNER_POLL_MS);
    // Keep the existing production startup grace and context bound.
    await Promise.race([ready.catch(()=>{}),pause(settings.local?0:SPLASH_GRACE_MS)]);
    if (closing) { await shutdown(); return; }
    if (startupError) throw startupError;
    launchedContext = actual?.context ?? settings.cap;
    atomic(path.join(directory,'frontend.json'), {url:`http://127.0.0.1:${server.address().port}`,context:launchedContext,pid:owner.pid,stamp:owner.stamp,context_pending:actual?.context == null,loading:!actual});
    published = true;
    drainPending();
  } catch (error) {
    if(ownsSession) mark('startup-failed');
    try { await shutdown(); } catch (cleanupError) { if(ownsSession)mark('cleanup-failed');console.error(label+' cleanup: '+cleanupError.message); }
    throw error;
  }
}
async function main() {
  const [operation,directory,kind,state,...args] = process.argv.slice(2);
  if (operation === 'serve') return serve(directory,kind,state,args);
  if (operation === 'wait') return serve(directory,null,null,[],localSettings(directory,kind,state,...args));
  if (operation === 'stop') return stopSession(directory,process.argv[1]);
  if (operation === 'release-claim') return releaseClaim(directory,kind,state);
  if (operation === 'register') { registerChild(directory,kind,state,args[0]);return; }
  if (operation === 'worker-pid') { process.stdout.write(String(verifyWorkerForBootstrap(directory,kind).pid));return; }
  throw new Error('invalid Splash session operation');
}
main().catch(error=>{console.error('Splash session: '+error.message);process.exitCode=1;});
