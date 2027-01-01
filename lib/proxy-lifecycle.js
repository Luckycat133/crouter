'use strict';

// Candidate cooldown scheduling, request cancellation scopes, and upstream piping.
const {createBoundedBuffer} = require('./http-proxy-utils.js');

const RETRYABLE_STATUSES = new Set([401, 402, 403, 429]);
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_DISCARD_DRAIN_BYTES = 64 * 1024;
const MAX_DISCARD_DRAIN_MS = 1000;
const noop = () => {};

function parseCooldownMs(value) {
  const raw = value === undefined || value === '' ? '300000' : String(value);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new Error('CROUTER_CANDIDATE_COOLDOWN_MS must be a non-negative integer');
  }
  return parsed;
}

// One physical HTTP socket may have many pipelined request scopes. Share
// terminal observation, not a permanent/bulk listener per request.
const socketScopes = new WeakMap();
function watchSocket(socket, callback) {
  if (!socket?.once || !socket.removeListener) return noop;
  let watch = socketScopes.get(socket);
  if (!watch) {
    const subscribers = new Set();
    const closed = () => { for (const notify of [...subscribers]) notify(); };
    // Node's HTTP server normally ends the writable side on peer FIN. If
    // an explicitly half-open server instead permits a response, keep it.
    const ended = () => { if (socket.destroyed || socket.writableEnded) closed(); };
    const dispose = () => {
      socket.removeListener('close', closed);
      socket.removeListener('end', ended);
      socketScopes.delete(socket);
    };
    watch = {subscribers,dispose};
    socketScopes.set(socket,watch);
    socket.once('close',closed);
    socket.on('end',ended);
  }
  watch.subscribers.add(callback);
  return () => {
    watch.subscribers.delete(callback);
    if (!watch.subscribers.size) watch.dispose();
  };
}

// One scope per client request; normal upload completion is not cancellation.
// Reconcile observable socket/request flags at admission as well as events:
// destroy/abort/finish can set the terminal flag before emitting its event.
function createRequestScope(clientReq, clientRes) {
  const controller = new AbortController();
  const { signal } = controller;
  const upstreamRequests = new Set();
  const upstreamResponses = new Set();
  const socket = clientReq.socket || clientRes.socket;
  let terminal = null;
  let unwatchSocket = noop;

  if (clientReq.listenerCount('error') === 0) clientReq.on('error', noop);
  if (clientRes.listenerCount('error') === 0) clientRes.on('error', noop);

  function releaseUpstreams() {
    for (const response of upstreamResponses) response.destroy();
    for (const request of upstreamRequests) request.destroy();
    upstreamResponses.clear();
    upstreamRequests.clear();
  }
  function track(set, stream) {
    // A destroy/abort may emit an error after its consumer has detached.
    if (stream.listenerCount('error') === 0) stream.on('error', noop);
    if (stopped()) { stream.destroy(); return false; }
    set.add(stream);
    stream.once('close', () => set.delete(stream));
    return true;
  }
  const trackRequest = stream => track(upstreamRequests, stream);
  const trackResponse = stream => track(upstreamResponses, stream);
  function settle(outcome) {
    if (terminal) return;
    terminal = outcome;
    cleanup();
    controller.abort();
    releaseUpstreams();
  }
  function cancel() {
    settle(clientRes.writableFinished ? 'finished' : 'cancelled');
  }
  function cleanup() {
    clientReq.removeListener('aborted', cancel);
    clientReq.removeListener('error', cancel);
    clientRes.removeListener('close', cancel);
    clientRes.removeListener('finish', onClientFinish);
    clientRes.removeListener('error', cancel);
    unwatchSocket();
  }
  function onClientFinish() { settle('finished'); }
  function stopped() {
    if (!terminal) {
      if (clientRes.writableFinished) onClientFinish();
      else if (clientReq.aborted || (clientReq.destroyed && !clientReq.complete) ||
        clientRes.destroyed || socket?.destroyed || socket?.writableEnded) cancel();
    }
    return Boolean(terminal || clientRes.writableEnded);
  }
  function cancelled() {
    stopped();
    return terminal === 'cancelled';
  }
  clientReq.once('aborted', cancel);
  clientReq.on('error', cancel);
  clientRes.once('close', cancel);
  clientRes.once('finish', onClientFinish);
  clientRes.on('error', cancel);
  unwatchSocket = watchSocket(socket, cancel);
  stopped();
  return {signal, upstreamRequests, upstreamResponses, trackRequest, trackResponse, cancel, stopped, cancelled};
}

// Shared body pump for pass-through and translated responses. A read chunk
// can create several downstream writes; pause before consuming the *next*
// chunk, resume on drain, and detach promptly on any terminal outcome.
// Transformers must separately bound state accumulated between chunks.
function consumeUpstreamBody(upstream, clientRes, scope, {onData, onEnd, onInterrupted}) {
  let active = true;
  let paused = false;
  const {signal, stopped} = scope;
  if (upstream.listenerCount('error') === 0) upstream.on('error', noop);
  function cleanup() {
    upstream.removeListener('data', data);
    upstream.removeListener('end', end);
    upstream.removeListener('aborted', aborted);
    upstream.removeListener('close', closed);
    upstream.removeListener('error', interrupted);
    clientRes?.removeListener('drain', drain);
    signal.removeEventListener('abort', stop);
  }
  function detach() {
    if (!active) return false;
    active = false;
    cleanup();
    return true;
  }
  function release() {
    if (!upstream.destroyed && !upstream.readableEnded) upstream.destroy();
  }
  function stop() {
    if (detach()) release();
  }
  function interrupted(error) {
    if (!detach()) return;
    try { if (!stopped()) onInterrupted(error); }
    finally { release(); }
  }
  function aborted() { interrupted(new Error('upstream response interrupted')); }
  function closed() { if (active) aborted(); }
  function end() {
    if (!detach() || stopped()) return;
    try { onEnd(); }
    catch (error) { if (!stopped()) onInterrupted(error); }
  }
  function pressure() {
    if (clientRes?.writableNeedDrain && !paused) {
      paused = true;
      upstream.pause();
    }
  }
  function drain() {
    if (!active || !paused || clientRes.writableNeedDrain) return;
    if (stopped()) { stop(); return; }
    paused = false;
    upstream.resume();
  }
  function data(chunk) {
    if (!active || stopped()) { stop(); return; }
    try {
      if (onData(chunk) === false || stopped()) { stop(); return; }
      pressure();
    } catch (error) { interrupted(error); }
  }
  upstream.on('error', interrupted);
  upstream.once('aborted', aborted);
  upstream.once('close', closed);
  upstream.once('end', end);
  clientRes?.on('drain', drain);
  signal.addEventListener('abort', stop, {once: true});
  if (stopped()) stop();
  else if (upstream.readableEnded) end();
  else if (upstream.destroyed || upstream.readableAborted) aborted();
  else {
    upstream.on('data', data);
    pressure();
  }
  return stop;
}

// Buffer only response types that require inspection/translation. An
// overflowing body never reaches the parser and its socket is closed even
// when the server refuses to send EOF.
function collectUpstreamBody(upstream, clientRes, scope, {
  maxBytes, timeoutMs, onComplete, onOverflow, onInterrupted, onTimeout,
}) {
  let timer, disposed = false;
  const buffer = createBoundedBuffer(maxBytes);
  function clear() {
    disposed = true;
    clearTimeout(timer);
    scope.signal.removeEventListener('abort', cancel);
  }
  function cancel() { clear(); buffer.clear(); }
  const stop = consumeUpstreamBody(upstream, clientRes, scope, {
    onData(chunk) {
      if (!buffer.append(chunk)) {
        cancel();
        onOverflow();
        return false;
      }
      return true;
    },
    onEnd() {
      const body = buffer.take();
      cancel();
      onComplete(body);
    },
    onInterrupted(error) { cancel(); onInterrupted(error); },
  });
  if (!disposed && !scope.stopped()) {
    scope.signal.addEventListener('abort', cancel, {once: true});
    if (timeoutMs) {
      timer = setTimeout(() => {
        stop(); cancel();
        if (!scope.stopped()) onTimeout();
      }, timeoutMs);
      timer.unref();
    }
  }
  return () => { stop(); cancel(); };
}

// Direct keypool rotation still drains a short rejected HTTP response, but
// a huge or never-ending diagnostic must not stall the next authorized key.
function discardUpstreamBody(upstream, scope, onDiscarded) {
  let timer, stop = noop;
  let finished = false;
  let bytes = 0;
  function clear() {
    clearTimeout(timer);
    scope.signal.removeEventListener('abort', clear);
  }
  function done() {
    if (finished) return;
    finished = true;
    clear();
    if (!scope.stopped()) onDiscarded();
  }
  function cutOff() { stop(); done(); }
  stop = consumeUpstreamBody(upstream, null, scope, {
    onData(chunk) {
      bytes += chunk.length;
      if (bytes > MAX_DISCARD_DRAIN_BYTES) { cutOff(); return false; }
      return true;
    },
    onEnd: done, onInterrupted: done,
  });
  if (!finished && !scope.stopped()) {
    timer = setTimeout(cutOff, MAX_DISCARD_DRAIN_MS);
    timer.unref();
    scope.signal.addEventListener('abort', clear, {once: true});
  }
}

// Once response bytes are committed, interruption must close, never replay.
function pipeUpstreamResponse(upRes, clientRes, scope) {
  if (scope.stopped()) { upRes.destroy(); return; }
  function upstreamInterrupted() {
    if (clientRes.writableFinished || scope.stopped()) return;
    if (clientRes.headersSent) clientRes.destroy();
    else clientRes.writeHead(502, { 'content-type': 'application/json' }).end(
      JSON.stringify({ error: { type: 'upstream_error', message: 'upstream response interrupted' } })
    );
    scope.cancel();
  }
  if (!upRes.readableEnded && (upRes.destroyed || upRes.readableAborted)) { upstreamInterrupted(); return; }
  if (!clientRes.headersSent) clientRes.writeHead(upRes.statusCode, upRes.headers);
  consumeUpstreamBody(upRes, clientRes, scope, {
    onData: chunk => { clientRes.write(chunk); },
    onEnd: () => clientRes.end(),
    onInterrupted: upstreamInterrupted,
  });
}

function createProxyLifecycle({ headerValue }) {
  function retryAfterMs(headers, now = Date.now()) {
    const raw = headerValue(headers, 'retry-after');
    if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
    const value = String(raw).trim();
    if (/^\d+(?:\.\d+)?$/.test(value)) {
      const ms = Math.ceil(Number(value) * 1000);
      return Number.isFinite(ms) ? Math.min(ms, MAX_RETRY_AFTER_MS) : MAX_RETRY_AFTER_MS;
    }
    // Require a clock field (`HH:MM:SS`) so RFC 9110 HTTP-dates and ISO-8601
    // timestamps parse while V8 loose bare-year strings (e.g. "retry 2099") fail.
    if (!/\d{1,2}:\d{2}:\d{2}/.test(value)) return 0;
    const at = Date.parse(value);
    const baseNow = Number.isFinite(now) ? now : Date.now();
    return Number.isFinite(at) ? Math.min(Math.max(0, at - baseNow), MAX_RETRY_AFTER_MS) : 0;
  }

  function createCandidateCooldown(count, value) {
    const baseMs = parseCooldownMs(value);
    const unavailableUntil = Array.from({length: count}, () => 0);
    const versions = Array.from({length: count}, () => 0);

    function select() {
      const now = Date.now();
      const order = [];
      let earliest = Infinity;
      for (let index = 0; index < count; index += 1) {
        if (unavailableUntil[index] <= now) order.push(index);
        else earliest = Math.min(earliest, unavailableUntil[index]);
      }
      // Build one admission snapshot per request. Cooling entries are not
      // last-resort fallbacks. Derive the retry header from that same clock read.
      return {
        order,
        retryAfterSeconds: order.length || !Number.isFinite(earliest) ? 0 : Math.ceil((earliest - now) / 1000),
      };
    }

    return {
      select,
      order: () => select().order,
      generation: (index) => versions[index],
      fail(index, headers) {
        const now = Date.now();
        unavailableUntil[index] = Math.max(unavailableUntil[index], now + Math.max(baseMs, retryAfterMs(headers, now)));
        versions[index] += 1;
      },
      clear(index, observedGeneration) {
        // The response may have started before another request saw a newer
        // rejection. That stale success must not erase its Retry-After.
        if (versions[index] === observedGeneration) unavailableUntil[index] = 0;
      },
    };
  }

  function writeCooldownResponse(response, retryAfterSeconds) {
    response.writeHead(503, {
      'content-type': 'application/json',
      'retry-after': String(retryAfterSeconds),
    });
    response.end(JSON.stringify({
      type: 'error',
      error: {type: 'overloaded_error', message: 'All configured candidates are cooling down; retry after the indicated interval.'},
    }));
  }

  return {
    MAX_RETRY_AFTER_MS,
    collectUpstreamBody,
    consumeUpstreamBody,
    createCandidateCooldown,
    createRequestScope,
    discardUpstreamBody,
    isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
    parseCooldownMs,
    pipeUpstreamResponse,
    retryAfterMs,
    writeCooldownResponse,
  };
}

module.exports = {
  MAX_RETRY_AFTER_MS,
  collectUpstreamBody,
  consumeUpstreamBody,
  createProxyLifecycle,
  createRequestScope,
  discardUpstreamBody,
  isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
  parseCooldownMs,
  pipeUpstreamResponse,
};
