'use strict';

const { stripHopHeaders } = require('./http-proxy-utils.js');

// Candidate cooldown scheduling, request cancellation scopes, and upstream piping.

const RETRYABLE_STATUSES = new Set([401, 402, 403, 429]);
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const noop = () => {};

function parseCooldownMs(value) {
  const raw = value === undefined || value === '' ? '300000' : String(value);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new Error('CROUTER_CANDIDATE_COOLDOWN_MS must be a non-negative integer');
  }
  return parsed;
}

// One scope per client request; normal upload completion is not cancellation.
function createRequestScope(clientReq, clientRes) {
  const controller = new AbortController();
  const { signal } = controller;
  const upstreamRequests = new Set();
  const upstreamResponses = new Set();
  let clientCancelled = false;
  let finishedNormally = false;

  if (clientReq.listenerCount('error') === 0) clientReq.on('error', noop);
  if (clientRes.listenerCount('error') === 0) clientRes.on('error', noop);

  function releaseUpstreams() {
    for (const response of upstreamResponses) response.destroy();
    for (const request of upstreamRequests) request.destroy();
  }
  function cancel() {
    if (!finishedNormally) clientCancelled = true;
    controller.abort();
    releaseUpstreams();
  }
  function cleanup() {
    clientReq.removeListener('aborted', cancel);
    clientReq.removeListener('error', cancel);
    clientRes.removeListener('close', onClientClose);
    clientRes.removeListener('finish', onClientFinish);
    clientRes.removeListener('error', cancel);
  }
  function onClientClose() {
    if (!clientRes.writableFinished) cancel();
    cleanup();
  }
  function onClientFinish() {
    // Release any discarded error response still draining after failover.
    finishedNormally = true;
    controller.abort();
    releaseUpstreams();
    cleanup();
  }
  function stopped() {
    return signal.aborted || clientRes.destroyed || clientRes.writableEnded;
  }
  function cancelled() {
    return clientCancelled;
  }
  clientReq.once('aborted', cancel);
  clientReq.on('error', cancel);
  clientRes.once('close', onClientClose);
  clientRes.once('finish', onClientFinish);
  clientRes.on('error', cancel);
  if (clientReq.aborted || clientRes.destroyed) cancel();
  return {signal, upstreamRequests, upstreamResponses, cancel, stopped, cancelled};
}

// Once response bytes are committed, interruption must close, never replay.
function pipeUpstreamResponse(upRes, clientRes, {cancel, stopped}) {
  if (stopped()) { upRes.destroy(); return; }
  let cleanedUp = false;
  function cleanupUpRes() {
    if (cleanedUp) return;
    cleanedUp = true;
    upRes.removeListener('error', upstreamInterrupted);
    upRes.removeListener('aborted', upstreamInterrupted);
    upRes.removeListener('close', onUpClose);
    upRes.removeListener('end', cleanupUpRes);
    clientRes.removeListener('close', cleanupUpRes);
  }
  function onUpClose() {
    cleanupUpRes();
    if (!upRes.complete) upstreamInterrupted();
  }
  function upstreamInterrupted() {
    cleanupUpRes();
    if (clientRes.writableFinished || stopped()) return;
    // Never replay a response after its headers or events were committed.
    if (clientRes.headersSent) clientRes.destroy();
    else clientRes.writeHead(502, { 'content-type': 'application/json' }).end(
      JSON.stringify({ error: { type: 'upstream_error', message: 'upstream response interrupted' } })
    );
    cancel();
  }
  upRes.once('error', upstreamInterrupted);
  upRes.once('aborted', upstreamInterrupted);
  upRes.once('close', onUpClose);
  upRes.once('end', cleanupUpRes);
  clientRes.once('close', cleanupUpRes);
  if (upRes.destroyed || upRes.readableAborted) {
    upstreamInterrupted();
    return;
  }
  if (!clientRes.headersSent) clientRes.writeHead(upRes.statusCode, stripHopHeaders(upRes.headers));
  upRes.pipe(clientRes);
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

    return {
      order() {
        const now = Date.now();
        const active = [];
        const cooling = [];
        for (let index = 0; index < count; index += 1) {
          if (unavailableUntil[index] <= now) active.push(index);
          else cooling.push(index);
        }
        cooling.sort((left, right) => unavailableUntil[left] - unavailableUntil[right] || left - right);
        // Cooling candidates stay at the tail as a last resort if every healthy
        // candidate also fails during this request.
        return active.concat(cooling);
      },
      fail(index, headers) {
        const now = Date.now();
        unavailableUntil[index] = now + Math.max(baseMs, retryAfterMs(headers, now));
      },
      clear(index) {
        unavailableUntil[index] = 0;
      },
    };
  }

  return {
    MAX_RETRY_AFTER_MS,
    createCandidateCooldown,
    createRequestScope,
    isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
    parseCooldownMs,
    pipeUpstreamResponse,
    retryAfterMs,
  };
}

module.exports = {
  MAX_RETRY_AFTER_MS,
  createProxyLifecycle,
  createRequestScope,
  isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
  parseCooldownMs,
  pipeUpstreamResponse,
};
