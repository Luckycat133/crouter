'use strict';

// Session-owned native HTTP wait gate. Readiness and ownership are supplied
// by the lifecycle controller, but this module alone owns client admission,
// pending/active scopes, transport termination, and streaming.
const http = require('node:http');
const {createRequestScope, pipeUpstreamResponse} = require('./proxy-common.js');

const MAX_SESSION_REQUESTS = 64;
const TRANSPORT_TIMEOUT_MS = 1800000;

function fail(res, message, status = 503) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {'content-type':'application/json', 'connection':'close'});
  res.end(JSON.stringify({type:'error',error:{type:'api_error',message}}));
}

function createWaitGateTransport({label, authorize, incompatible, preparePeer}) {
  const entries = new Set(), pending = new Set();
  let published = false, phase = 'loading', binding = null, failureMessage;
  let scheduled = null, admitting = false;

  function failEntry(entry, message, status) {
    if (entry.scope.stopped()) return;
    // Free exactly this upload/response and slot. Once native headers exist
    // a failure closes the committed stream instead of replaying any bytes.
    entry.scope.cancel();
    fail(entry.res,message,status);
  }
  function cancelScheduled() {
    if (scheduled !== null) clearImmediate(scheduled);
    scheduled = null;
  }
  function settleAll(message, status) {
    cancelScheduled();
    for (const entry of entries) failEntry(entry,message,status);
  }
  function invalidate(message) {
    if (phase === 'closing' || phase === 'failed') return;
    phase = 'failed';
    failureMessage = message;
    settleAll(message,503);
  }
  function close() {
    if (phase === 'closing') return;
    phase = 'closing';
    settleAll(`${label} session closed before this request completed.`,503);
  }

  function forward(entry, backend, peer=null) {
    const {req,res,scope} = entry;
    if (scope.stopped() || (peer && (peer.destroyed || peer.readableEnded || peer.writableEnded))) {
      peer?.destroy();
      if(!scope.stopped())failEntry(entry,`The native ${label} connection ended; the request was not replayed.`,502);
      return;
    }
    let receivedHeaders = false;
    const port = backend.port;
    const failure = `The native ${label} connection ended; the request was not replayed.`;
    try {
      // A verified peer is deliberately unpooled. Supplying exactly its
      // connected socket prevents HTTP from dialing a replacement listener
      // after the proof, or reusing a socket from another lease.
      const peerOptions=peer ? {createConnection:()=>peer} : {};
      if(peer)scope.signal.addEventListener('abort',()=>peer.destroy(),{once:true});
      const outgoing = http.request({
        ...peerOptions,host:'127.0.0.1',port,method:req.method,path:req.url,
        headers:{...req.headers,host:`127.0.0.1:${port}`,...(peer?{connection:'close'}:{})},
        timeout:TRANSPORT_TIMEOUT_MS,signal:scope.signal,
      }, response => {
        receivedHeaders = true;
        if (!scope.trackResponse(response)) return;
        // The private native socket is deliberately one-shot, independently
        // of the downstream client's HTTP keep-alive. Do not propagate that
        // artificial hop's close directive to a completed client upload.
        if(peer){delete response.headers.connection;delete response.headers['keep-alive'];}
        // If the native server answers before the client's upload has
        // completed, the downstream socket cannot safely be reused after
        // we unpipe/abort that unfinished upload on response completion.
        // Preserve the response body/status and every end-to-end header.
        if (!req.readableEnded || !outgoing.writableFinished) {
          response.headers.connection = 'close';
          res.shouldKeepAlive = false;
        }
        pipeUpstreamResponse(response,res,scope);
      });
      entry.outgoing = outgoing;
      outgoing.on('timeout',()=>outgoing.destroy(new Error(`native ${label} transport timeout`)));
      outgoing.on('error',()=>{if(!receivedHeaders)failEntry(entry,failure,502);});
      if (scope.trackRequest(outgoing)) req.pipe(outgoing);
    } catch { peer?.destroy();failEntry(entry,failure,502); }
  }

  function schedule() {
    if (scheduled !== null || admitting || !published || phase !== 'ready' || !pending.size) return;
    // A synchronous Set drain starves poll/close/aborted callbacks; deferred
    // serial admission gives each pending peer an I/O turn before it can
    // open a native request. Never create one promise per waiting entry.
    scheduled = setImmediate(admitOne);
  }
  async function beforeAdmission(operation,signal,dispose=()=>{}) {
    if(signal.aborted)return false;
    let abort;
    const canceled=new Promise(resolve=>{
      abort=()=>resolve(false);
      signal.addEventListener('abort',abort,{once:true});
    });
    try {
      // Fence even a delayed/uncooperative verifier (or connected-peer
      // preparation). A late peer must be destroyed rather than leaked or
      // attached to a request whose admission was already cancelled.
      const running=Promise.resolve().then(()=>signal.aborted?false:operation()).then(value=>{
        if(signal.aborted){dispose(value);return false;}
        return value;
      });
      return await Promise.race([running,canceled]);
    } finally { signal.removeEventListener('abort',abort); }
  }
  async function admitOne() {
    scheduled = null;
    if (!published || phase !== 'ready' || !pending.size) return;
    const entry = pending.values().next().value, backend = binding;
    pending.delete(entry);
    admitting = true;
    let peer=null,handedOff=false;
    try {
      if (entry.scope.stopped()) return;
      const allowed = await beforeAdmission(()=>authorize(backend,entry.scope.signal),entry.scope.signal);
      // The await may finish after cancellation, worker invalidation or
      // shutdown. An obsolete permit is never authority for a new request.
      if (entry.scope.stopped() || phase !== 'ready' || binding !== backend) return;
      if (!allowed) { failEntry(entry,`${label} session is no longer verified.`,503); return; }
      const mismatch = incompatible(backend);
      if (mismatch) { failEntry(entry,mismatch,503); return; }
      if(preparePeer){
        peer=await beforeAdmission(()=>preparePeer(backend,entry.scope.signal),entry.scope.signal,value=>value?.destroy?.());
        if(entry.scope.stopped()||phase!=='ready'||binding!==backend)return;
        if(!peer){failEntry(entry,`The native ${label} endpoint ownership cannot be verified; input was not sent.`,503);return;}
      }
      forward(entry,backend,peer);handedOff=true;
    } catch {
      failEntry(entry,`${label} session is no longer verified.`,503);
    } finally {
      if(!handedOff&&peer)peer.destroy();
      admitting = false;
      schedule();
    }
  }
  function handle(req,res) {
    req.pause();
    const scope = createRequestScope(req,res);
    if (scope.stopped()) return;
    if (phase === 'closing') return fail(res,`${label} session is closing.`);
    if (phase === 'failed') return fail(res,failureMessage);
    // Account for terminal flags that became observable before their close
    // callbacks. The same 64 slots include both live waiting and active work.
    for (const entry of entries) entry.scope.stopped();
    if (entries.size >= MAX_SESSION_REQUESTS) return fail(res,`${label} is loading and its session request queue is full.`,429);
    const entry = {req,res,scope,outgoing:null};
    entries.add(entry);
    pending.add(entry);
    scope.signal.addEventListener('abort',()=>{
      pending.delete(entry);
      entries.delete(entry);
      if (entry.outgoing) req.unpipe(entry.outgoing);
    },{once:true});
    if (scope.stopped()) return;
    schedule();
  }
  function ready(backend) {
    if (phase !== 'loading') return;
    binding = backend;
    phase = 'ready';
    schedule();
  }
  function publish() {
    published = true;
    schedule();
  }
  return {handle,ready,publish,invalidate,close};
}

module.exports = {createWaitGateTransport,MAX_SESSION_REQUESTS,TRANSPORT_TIMEOUT_MS};
