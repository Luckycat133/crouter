'use strict';

// Shared request/auth/failover/SSE primitives for local proxies (`bin/gateway`,
// `bin/keypool-proxy`, `lib/anthropic-openai-proxy.mjs`, `lib/ollama-heartbeat-proxy.mjs`).

const RETRYABLE_STATUSES = new Set([401, 402, 403, 429]);
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const STRIPPED_HEADERS = new Set([
  'host',
  'authorization',
  'x-api-key',
  'anthropic-auth-token',
  'connection',
  'proxy-connection',
]);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'transfer-encoding',
  'trailer',
]);
const ANTHROPIC_ERROR_TYPES = new Map([
  [400, 'invalid_request_error'],
  [401, 'authentication_error'],
  [403, 'permission_error'],
  [404, 'not_found_error'],
  [413, 'request_too_large'],
  [422, 'invalid_request_error'],
  [429, 'rate_limit_error'],
  [529, 'overloaded_error'],
]);
const noop = () => {};

function parseListenPort(name, value) {
  const raw = String(value ?? '');
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return parsed;
}

function parsePositiveNumber(name, value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return parsed;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (typeof block === 'string') return block;
    if (!block || typeof block !== 'object') return '';
    return block.type === 'text' ? (block.text || '') : '';
  }).filter(Boolean).join('\n');
}

function headerValue(headers, lowerName) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const fetched = headers.get(lowerName);
    return fetched === null ? undefined : fetched;
  }
  let raw = headers[lowerName];
  if (raw === undefined) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lowerName) {
        raw = value;
        break;
      }
    }
  }
  return Array.isArray(raw) ? raw[0] : raw;
}

function stripHopHeaders(headers, overrides = {}) {
  const result = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value !== undefined && !HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      result[name] = value;
    }
  }
  return { ...result, ...overrides };
}

function anthropicErrorType(status) {
  return ANTHROPIC_ERROR_TYPES.get(Number(status)) || 'api_error';
}

function parseUpstreamError(rawBody, status = 502) {
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const trimmed = text.trim();
  let detail = trimmed;
  let type = anthropicErrorType(status);
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.error?.type === 'string' && parsed.error.type.trim()) {
          type = parsed.error.type.trim();
        }
        if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) {
          detail = parsed.error.message.trim();
        } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
          detail = parsed.error.trim();
        } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
          detail = parsed.message.trim();
        }
      }
    } catch (_) {
      // Non-JSON upstream bodies travel as plain diagnostic text.
    }
  }
  return {
    status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
    type,
    detail,
  };
}

function formatUpstreamError(label, status, rawBody) {
  const parsed = parseUpstreamError(rawBody, status);
  const code = Number.isInteger(status) && status > 0 ? status : parsed.status;
  return {
    status: parsed.status,
    type: parsed.type,
    message: parsed.detail ? `${label} returned HTTP ${code}: ${parsed.detail}` : `${label} returned HTTP ${code}`,
  };
}

function writeSseEvent(response, name, data) {
  if (!response.destroyed && !response.writableEnded) {
    response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

function writeAnthropicError(response, { status = 502, type, message, streaming = false, headers } = {}) {
  const normalizedStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
  const payload = {
    type: 'error',
    error: {
      type: type || anthropicErrorType(normalizedStatus),
      message: String(message || 'upstream error'),
    },
  };
  if (streaming && response.headersSent) {
    writeSseEvent(response, 'error', payload);
    if (!response.destroyed && !response.writableEnded) response.end();
    return;
  }
  if (!response.headersSent) {
    const outHeaders = { 'content-type': 'application/json' };
    const retryAfter = headerValue(headers, 'retry-after');
    if (retryAfter !== undefined) {
      outHeaders['retry-after'] = retryAfter;
    }
    response.writeHead(normalizedStatus, outHeaders);
    response.end(JSON.stringify(payload));
  }
}

function startSseHeartbeat(response, headerName, comment, intervalMs) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    [headerName]: '1',
  });
  response.flushHeaders();
  response.write(`: ${comment}\n\n`);
  let timer = setInterval(() => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(`: ${comment}\n\n`);
    }
  }, intervalMs);
  timer.unref();
  return function stopHeartbeat() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function createSseDataParser(onData, onError) {
  let buffer = '';
  function emitPayload(raw) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[DONE]') return true;
    try {
      onData(JSON.parse(trimmed));
      return true;
    } catch (error) {
      if (onError) onError(error, trimmed);
      return false;
    }
  }
  function consumeFrame(frame) {
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length === 0) return;
    if (dataLines.length === 1) {
      emitPayload(dataLines[0]);
      return;
    }
    // WHATWG SSE concatenates multi-line `data:` fields within one event with `\n`.
    // Fall back to line-by-line parsing when an upstream batches standalone JSON lines.
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') return;
    try {
      onData(JSON.parse(joined));
    } catch (_) {
      for (const item of dataLines) emitPayload(item);
    }
  }
  return {
    push(chunk) {
      buffer += String(chunk).replace(/\r\n?/g, '\n');
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary < 0) break;
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        consumeFrame(frame);
      }
    },
    flush() {
      if (!buffer.trim()) {
        buffer = '';
        return;
      }
      const trailing = buffer;
      buffer = '';
      consumeFrame(trailing);
    },
  };
}

function configureLongLivedServer(server, errorPrefix) {
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  server.on('error', (error) => {
    process.stderr.write(`${errorPrefix}: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
  // Disable Node's default 300s requestTimeout / 60s headersTimeout for long local runs.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  const shutdown = () => server.close(() => process.exit(0));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, shutdown);
  }
  return server;
}

function requestToken(headers) {
  const authorization = String(headerValue(headers, 'authorization') || '');
  if (authorization.slice(0, 7).toLowerCase() === 'bearer ') return authorization.slice(7);
  return String(headerValue(headers, 'x-api-key') || headerValue(headers, 'anthropic-auth-token') || '');
}

function forwardHeaders(source, dropContentLength) {
  const headers = {};
  for (const [name, value] of Object.entries(source)) {
    const lower = name.toLowerCase();
    if (STRIPPED_HEADERS.has(lower)) continue;
    if (dropContentLength && (lower === 'content-length' || lower === 'transfer-encoding')) continue;
    headers[name] = value;
  }
  return headers;
}

function applyAuth(headers, type, token, noneAsBearer) {
  if (type === 'none') {
    if (noneAsBearer) headers.authorization = 'Bearer ' + (token || 'crouter');
  } else if (type === 'x-api-key') {
    headers['x-api-key'] = token;
  } else if (type === 'bearer') {
    headers.authorization = 'Bearer ' + token;
  } else if (type === 'both') {
    headers.authorization = 'Bearer ' + token;
    headers['x-api-key'] = token;
  } else {
    throw new Error('unsupported candidate auth type: ' + type);
  }
  return headers;
}

function parseCooldownMs(value) {
  const raw = value === undefined || value === '' ? '300000' : String(value);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new Error('CROUTER_CANDIDATE_COOLDOWN_MS must be a non-negative integer');
  }
  return parsed;
}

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
  function upstreamInterrupted() {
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
  upRes.once('close', () => { if (!upRes.complete) upstreamInterrupted(); });
  if (upRes.destroyed || upRes.readableAborted) {
    upstreamInterrupted();
    return;
  }
  if (!clientRes.headersSent) clientRes.writeHead(upRes.statusCode, upRes.headers);
  upRes.pipe(clientRes);
}

module.exports = {
  MAX_RETRY_AFTER_MS,
  anthropicErrorType,
  applyAuth,
  configureLongLivedServer,
  contentText,
  createCandidateCooldown,
  createRequestScope,
  createSseDataParser,
  formatUpstreamError,
  forwardHeaders,
  headerValue,
  isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
  parseCooldownMs,
  parseListenPort,
  parsePositiveNumber,
  parseUpstreamError,
  pipeUpstreamResponse,
  requestToken,
  retryAfterMs,
  startSseHeartbeat,
  stripHopHeaders,
  writeAnthropicError,
  writeSseEvent,
};
