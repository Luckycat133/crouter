#!/usr/bin/env node
'use strict';
// Session-owned native transport wait gate for direct local and Splash launches.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {createBoundedBuffer} = require('./proxy-common.js');
const {createWaitGateTransport,TRANSPORT_TIMEOUT_MS} = require('./wait-gate-transport.js');
const {expectedBinding,validateReceipt,readLease}=require('./splash-lease.js');
const {connectVerifiedPeer}=require('./splash-endpoint.js');
const registeredLease=require('./local-runtime-lease.js');
const legacyRuntime=require('./legacy-local-runtime.js');
const {connectRuntimePeer}=require('./local-runtime-endpoint.js');
const {readJsonSync}=require('./registry-snapshot.js');
const {kinds}=require('./splash-registry.js');
const {
  STOP_TIMEOUT_MS, POLL_MS, pidNumber, identity, identityAsync, alive:processAlive, sameBirth, makeRecord, checkRecord, requireDirectory,
  requireCallerParent, verifyWorker, verifyWorkerForBootstrap,
  parentAlive, registerChild, gateRegistered, atomic, readRecord, stopOwned, stopSession, pause,
} = require('./session-process.js');
const helper = path.join(__dirname, 'splash-runtime.js');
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
function sources(kind, args) {
  const [model, target, draft, port, cap, session, binary, wait, mmproj] = args;
  if (!kinds[kind]?.includes(model) || !binary) throw new Error('invalid Splash session model');
  const targetStat = fs.statSync(target);
  const isGgufTarget = targetStat.isFile() && path.extname(target).toLowerCase() === '.gguf';
  const supportsGguf = kind === 'inkling-unbound' || kind === 'qwen4';
  if (!fs.statSync(draft).isDirectory() || (kind === 'inkling-unbound' ? !isGgufTarget : (supportsGguf ? !isGgufTarget && !targetStat.isDirectory() : !targetStat.isDirectory()))) throw new Error('invalid local Splash model or draft source');
  if (kind === 'inkling-unbound' ? !mmproj || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf' : (mmproj ? (!isGgufTarget || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf') : false)) throw new Error('invalid Splash projector binding');
  positive(port,65535); positive(cap,1048576); positive(session); positive(wait,3600);
  return {cap:Number(cap), session:Number(session), model, port:Number(port),target,draft,binary,mmproj};
}
function localSettings(directory, workerArg, sessionArg, urlArg, contextArg, model, endpointMode = 'fixed', state, token) {
  const worker = pidNumber(workerArg), session = pidNumber(sessionArg);
  const cap = contextArg === '' ? null : positive(contextArg, 2147483647);
  const url = new URL(urlArg);
  if (!['fixed','songe-dynamic','registered','legacy'].includes(endpointMode)) throw new Error('invalid local session endpoint mode');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== urlArg ||
      typeof model !== 'string' || !model || model.length>512 || !/^[A-Za-z0-9._:/@\[\]-]+$/.test(model)) throw new Error('invalid local session binding');
  const parent = requireCallerParent(session);
  const workerRecord = verifyWorker(directory, parent, worker);
  let registered=null,legacy=null;
  if(endpointMode==='registered'){
    if(!path.isAbsolute(state)||!leaseToken(token))throw Error('invalid registered local session binding');
    registered={state,token,plan:readJsonSync(path.join(directory,'plan.json'))};
  }else if(endpointMode==='legacy'){
    if(!['bonsai','mlx-vlm','llama-cpp'].includes(state)||token!==undefined)throw Error('invalid legacy local session binding');
    legacy=state;
  }else if(state!==undefined||token!==undefined)throw Error('invalid local session endpoint mode');
  return {workerRecord, session, cap, model, url:urlArg, port:Number(url.port), local:true,dynamicEndpoint:endpointMode==='songe-dynamic',registered,legacy};
}
function liveChild(record,current) {
  return Boolean(record&&processAlive(current)&&sameBirth(record,current)&&current.parent===record.parent);
}
async function waitBackend(directory, settings, signal) {
  // Preserve the pre-publication ready/failure snapshot. Only the first
  // iteration runs synchronously, before a usable frontend exists.
  let initial = true;
  while (!signal.aborted) {
    if (fs.existsSync(path.join(directory,'failed'))) throw new Error('local startup hook failed');
    const worker = initial ? identity(settings.workerRecord.pid) : await identityAsync(settings.workerRecord.pid,signal);
    if (signal.aborted) break;
    if (!liveChild(settings.workerRecord,worker)) throw new Error('local startup worker exited');
    if (fs.existsSync(path.join(directory,'failed'))) throw new Error('local startup hook failed');
    const result = readRecord(directory,'backend.json',true);
    if (result) {
      if (result.context !== null) {
        if (typeof result.context !== 'number') throw new Error('invalid local startup context');
        positive(result.context);
      }
      if (settings.dynamicEndpoint) {
        const url=new URL(result.url);
        if(result.service!=='songe'||url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==result.url)throw new Error('invalid Songe startup endpoint');
        const adapter=checkRecord(result.adapter||{},'adapter',{pid:settings.workerRecord.pid,stamp:settings.workerRecord.stamp});
        const current=initial ? identity(adapter.pid) : await identityAsync(adapter.pid,signal);
        if(signal.aborted)break;
        if(result.adapter.url!==result.url||result.adapter.model!==result.model||!liveChild(adapter,current))throw new Error('invalid Songe startup adapter ownership');
        result.adapter=adapter;
      }
      if ((!settings.dynamicEndpoint && result.url !== settings.url) || result.model !== settings.model ||
          (result.context !== null && settings.cap !== null && result.context > settings.cap)) throw new Error('invalid local startup result');
      if(settings.registered){
        const selected=settings.registered,expected=registeredLease.expectedBinding(selected.plan,selected.state,selected.token,settings.workerRecord);
        if(expected.url!==settings.url||expected.model!==settings.model||result.service!=='local-'+expected.backend)throw Error('invalid registered local startup binding');
        const receipt=registeredLease.validateReceipt(result.registered,expected);
        if(receipt.url!==result.url||receipt.context!==result.context||receipt.model!==result.model)throw Error('invalid registered local startup receipt');
        await registeredLease.readLease(receipt,signal);
        result.registered=receipt;
      }else if(settings.legacy){
        const service={bonsai:'mlx-anthropic-adapter','mlx-vlm':'inkling-mlx-vlm','llama-cpp':'inkling-unbound-llama-cpp'}[settings.legacy];
        if(result.service!==service)throw Error('invalid legacy local startup service');
        result.legacy=legacyRuntime.validateReady(result.legacy,{provider:settings.legacy,model:settings.model,url:settings.url});
        if(!await legacyRuntime.readyProcesses(result.legacy,signal))throw Error('legacy local startup process identity changed');
      }
      return result;
    }
    initial = false;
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
  let closing = false, ownsSession = false, leaseClaim = null, launchedContext, actual = null, startupError = null;
  const label = settings.local ? 'Local model' : 'Splash';
  const lifecycle = new AbortController();
  let server, acquiring, ready, monitor, shutdownPromise, monitoring = false;
  const startupMessage = settings.local ?
    'The local provider could not start. Inspect this session startup.log and gate.log, and the provider native log before retrying.' :
    'Splash could not load the selected model. Inspect its server.log, then re-enter crouter splash.';
  function mark(name) { try { fs.writeFileSync(path.join(directory,name),'', {mode:0o600}); } catch {} }
  // Each admission has its own abortable, exact process-evidence snapshot.
  // Keep checks off the HTTP event loop and do not share stale permits across
  // clients. The periodic owner check uses the same verification rules.
  async function inspectOwnership(binding, signal) {
    const workerRecord = settings.local && binding ? settings.workerRecord : null;
    const needsAdapter=Boolean(workerRecord&&settings.dynamicEndpoint);
    const adapterRecord=needsAdapter ? binding.adapter : null;
    const [parent,worker,adapter] = await Promise.all([
      identityAsync(settings.session,signal),
      workerRecord ? identityAsync(workerRecord.pid,signal) : null,
      adapterRecord ? identityAsync(adapterRecord.pid,signal) : null,
    ]);
    return {
      parent:process.ppid===owner.parent&&processAlive(parent)&&parent.stamp===owner.parentStamp,
      worker:!workerRecord||liveChild(workerRecord,worker),
      adapter:!needsAdapter||liveChild(adapterRecord,adapter),
    };
  }
  function invalidateWorker(adapterLost) {
    if (startupError || closing) return;
    startupError = new Error(adapterLost?'Songe adapter exited after readiness':'local startup worker exited after readiness');
    const message = adapterLost?'The Songe adapter exited; the selected backend is no longer verified. Re-enter crouter.':'The local startup worker exited; the selected backend is no longer verified. Re-enter crouter.';
    mark('startup-failed');
    console.error('Local provider: '+startupError.message);
    transport.invalidate(message);
  }
  function invalidateBoundLease() {
    if(startupError||closing)return;
    startupError=Error(settings.legacy?'Legacy local native or adapter identity changed after readiness':settings.registered?'Registered local lease or endpoint identity changed after readiness':'Splash native lease or endpoint identity changed after readiness');
    mark('startup-failed');console.error(label+': '+startupError.message);
    transport.invalidate(settings.legacy?'The legacy local endpoint is no longer verified. Re-enter crouter; input was not replayed.':settings.registered?'The registered local lease is no longer verified. Re-enter crouter; input was not replayed.':'The Splash native lease is no longer verified. Re-enter crouter splash; input was not replayed.');
  }
  async function verifyBoundLease(binding,signal) {
    if(closing||signal.aborted||startupError)return false;
    try{
      if(settings.registered)await registeredLease.readLease(binding.registered,signal);
      else if(settings.legacy){if(!await legacyRuntime.readyProcesses(binding.legacy,signal))throw Error('legacy process identity changed');}
      else await readLease(binding,signal);
      return !closing&&!signal.aborted&&!startupError;
    }catch{if(!closing&&!signal.aborted)invalidateBoundLease();return false;}
  }
  async function prepareBoundPeer(binding,signal) {
    if(closing||signal.aborted||startupError)return null;
    let peer;
    try{
      if(settings.registered){
        const b=binding.registered.binding;
        peer=await connectRuntimePeer(b.adapter||b.native,binding.port,signal);
      }else if(settings.dynamicEndpoint){
        peer=await connectVerifiedPeer(binding.adapter,binding.port,signal);
      }else if(settings.legacy){
        const b=binding.legacy;
        // A compatible old standalone adapter has no internal generation
        // guard. Verify its native endpoint at admission as well, without
        // pretending that separate socket proves its later upstream hop.
        if(!b.bound){const native=await connectVerifiedPeer(b.native,b.nativePort,signal);native.destroy();}
        peer=await connectVerifiedPeer(b.adapter,binding.port,signal);
      }
      else peer=await connectVerifiedPeer(binding.binding.process,binding.port,signal);
      // A sibling operation may have revoked this exact lease while the TCP
      // handshaking/owner proof was in flight. Never reuse an obsolete permit.
      if(!await (settings.dynamicEndpoint?authorize(binding,signal):verifyBoundLease(binding,signal))){peer.destroy();return null;}
      if(peer.destroyed||peer.readableEnded||peer.writableEnded){peer.destroy();return null;}
      return peer;
    }catch{
      peer?.destroy();
      // Transient peer inspection failure rejects only this request; durable
      // exact-lease or process-generation loss invalidates this gate.
      if(!closing&&!signal.aborted)await (settings.dynamicEndpoint?authorize(binding,signal):verifyBoundLease(binding,signal));
      return null;
    }
  }
  async function authorize(binding, signal) {
    if (closing || signal.aborted) return false;
    if (isCancelled() || process.ppid !== owner.parent) { stop(); return false; }
    const checked = await inspectOwnership(binding,signal);
    if (closing || signal.aborted) return false;
    if (isCancelled() || process.ppid !== owner.parent || !checked.parent) { stop(); return false; }
    if (!checked.worker || !checked.adapter) { invalidateWorker(checked.worker&&!checked.adapter); return false; }
    return settings.local&&!settings.registered&&!settings.legacy || await verifyBoundLease(binding,signal);
  }
  const transport = createWaitGateTransport({
    label,authorize,preparePeer:settings.local&&!settings.registered&&!settings.legacy&&!settings.dynamicEndpoint?null:prepareBoundPeer,
    incompatible(backend) {
      if (backend.context === null || launchedContext === null || backend.context >= launchedContext) return null;
      return settings.local ?
        'The local provider context is smaller than this client window; start with CROUTER_LOCAL_WAIT_FOR_READY=1 to use synchronous readiness. Input was not sent or truncated.' :
        `Splash automatically selected ${backend.context} context tokens, below this client's ${launchedContext}. Run SPLASH_WAIT_FOR_READY=1 crouter splash --model ${settings.model} to launch with its actual window; input was not sent or truncated.`;
    },
  });
  function startupFailed(error) {
    if (!closing) {
      startupError = error; mark('startup-failed');
      console.error(`${settings.local?'Local provider':'Splash'}: ${error.message}`);
      transport.invalidate(startupMessage);
    }
    throw error;
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    lifecycle.abort();
    shutdownPromise = (async () => {
      clearInterval(monitor);
      // No owner publication means no claim over the registered worker or
      // lease. A rejected duplicate must not run another gate's cleanup.
      if (!ownsSession) return;
      server?.close();
      transport.close();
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
    server = http.createServer(transport.handle);
    server.requestTimeout = TRANSPORT_TIMEOUT_MS; server.headersTimeout = TRANSPORT_TIMEOUT_MS;
    await new Promise((resolve,reject)=>{
      const closed=()=>{server.removeListener('error',reject);if(closing)resolve();else reject(new Error('session listener closed before readiness'));};
      server.once('error',reject);server.once('close',closed);
      server.listen(0,'127.0.0.1',()=>{server.removeListener('close',closed);server.removeListener('error',reject);resolve();});
    });
    if (closing) { await shutdown(); return; }
    server.on('error',error=>{console.error(label+' listener: '+error.message);mark('startup-failed');process.exitCode=1;stop();});
    if (isCancelled() || !parentAlive(settings.session,owner.parentStamp)) { await shutdown(); return; }
    if (settings.local) ready = waitBackend(directory,settings,lifecycle.signal);
    else {
      // The gate (not the original shell PID) owns its direct child.
      // Persist the exact claim before acquisition; cleanup does not depend
      // on the helper successfully returning a complete result.
      const claim={token:crypto.randomUUID(),kind,state,gatePid:owner.pid,gateStamp:owner.stamp};
      atomic(path.join(directory,'lease.json'),claim);leaseClaim=claim;
      const acquisitionArgs=[...args];acquisitionArgs[5]=String(process.pid);
      acquiring = command(['acquire',kind,state,...acquisitionArgs,'--lease-token',leaseClaim.token,'--cancel-file',path.join(directory,'cancelled')]);
      ready = acquiring.result.then(async output=>{
        const expected=expectedBinding({...settings,kind,state,token:leaseClaim.token,owner});
        const result=validateReceipt(JSON.parse(output),expected);
        await readLease(result,lifecycle.signal);
        return result;
      });
    }
    ready = ready.then(result=>{
      actual = result;
      transport.ready({...result,port:settings.dynamicEndpoint?Number(new URL(result.url).port):settings.port});
      return result;
    },startupFailed);
    ready.catch(()=>{}); // observe even without a client
    monitor = setInterval(async()=>{
      if (closing || monitoring) return;
      monitoring = true;
      try {
        if (isCancelled() || process.ppid !== owner.parent) { stop();return; }
        const checked = await inspectOwnership(actual,lifecycle.signal);
        if (closing) return;
        if (isCancelled() || process.ppid !== owner.parent || !checked.parent) stop();
        else if (!checked.worker || !checked.adapter) invalidateWorker(checked.worker&&!checked.adapter);
        else if((!settings.local||settings.registered||settings.legacy)&&actual&&!startupError)await verifyBoundLease(actual,lifecycle.signal);
      } catch (error) {
        if (!closing) { console.error(label+' ownership: '+error.message);mark('startup-failed');process.exitCode=1;stop(); }
      } finally { monitoring = false; }
    },OWNER_POLL_MS);
    // Keep the existing production startup grace and context bound.
    await Promise.race([ready.catch(()=>{}),pause(settings.local?0:SPLASH_GRACE_MS)]);
    if (closing) { await shutdown(); return; }
    if (startupError) throw startupError;
    launchedContext = actual?.context ?? settings.cap;
    atomic(path.join(directory,'frontend.json'), {url:`http://127.0.0.1:${server.address().port}`,context:launchedContext,pid:owner.pid,stamp:owner.stamp,context_pending:actual?.context == null,loading:!actual});
    transport.publish();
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
