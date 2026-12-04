'use strict';

// Shared request/auth/failover/SSE primitives for local proxies (`bin/gateway`,
// `bin/keypool-proxy`, `lib/anthropic-openai-proxy.mjs`, `lib/ollama-heartbeat-proxy.mjs`).

const RETRYABLE_STATUSES = new Set([401, 402, 403, 429]);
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
    if (headers && headers['retry-after'] !== undefined) {
      outHeaders['retry-after'] = headers['retry-after'];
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
  function consumeFrame(frame) {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        onData(JSON.parse(data));
      } catch (error) {
        if (onError) onError(error, data);
      }
    }
  }
  return {
    push(chunk) {
      buffer += String(chunk).replace(/\r\n/g, '\n');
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
  const authorization = String(headers.authorization || '');
  if (authorization.slice(0, 7).toLowerCase() === 'bearer ') return authorization.slice(7);
  return String(headers['x-api-key'] || headers['anthropic-auth-token'] || '');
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

function retryAfterMs(headers, now) {
  if (!headers) return 0;
  const rawValue = headers['retry-after'];
  const raw = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const value = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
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
  function cancel() {
    controller.abort();
    for (const response of upstreamResponses) response.destroy();
    for (const request of upstreamRequests) request.destroy();
  }
  function onClientClose() {
    if (!clientRes.writableFinished) cancel();
    cleanup();
  }
  function cleanup() {
    clientReq.removeListener('aborted', cancel);
    clientRes.removeListener('close', onClientClose);
    clientRes.removeListener('finish', onClientFinish);
  }
  function onClientFinish() {
    // Also release any discarded error response still draining after failover.
    cancel();
    cleanup();
  }
  function stopped() {
    return signal.aborted || clientRes.destroyed || clientRes.writableEnded;
  }
  clientReq.once('aborted', cancel);
  clientReq.on('error', cancel);
  clientRes.once('close', onClientClose);
  clientRes.once('finish', onClientFinish);
  clientRes.on('error', cancel);
  if (clientReq.aborted || clientRes.destroyed) cancel();
  return {signal, upstreamRequests, upstreamResponses, cancel, stopped};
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
  anthropicErrorType,
  applyAuth,
  configureLongLivedServer,
  contentText,
  createCandidateCooldown,
  createRequestScope,
  createSseDataParser,
  formatUpstreamError,
  forwardHeaders,
  isRetryableStatus: (status) => RETRYABLE_STATUSES.has(status),
  parseListenPort,
  parsePositiveNumber,
  parseUpstreamError,
  pipeUpstreamResponse,
  requestToken,
  startSseHeartbeat,
  stripHopHeaders,
  writeAnthropicError,
  writeSseEvent,
};
