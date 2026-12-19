'use strict';

// Shared request/auth/failover/SSE primitives for local proxies (`bin/gateway`,
// `bin/keypool-proxy`, `lib/anthropic-openai-proxy.mjs`, `lib/ollama-heartbeat-proxy.mjs`).

const { createProxySse } = require('./proxy-sse.js');
const { createProxyLifecycle } = require('./proxy-lifecycle.js');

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

const sse = createProxySse({ headerValue });
const lifecycle = createProxyLifecycle({ headerValue });

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

function readBoundedBody(stream, { maxBytes = DEFAULT_MAX_BODY_BYTES, isStopped } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    }
    function onData(chunk) {
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        const err = new Error(`request body exceeds maximum size of ${maxBytes} bytes`);
        err.code = 'ERR_BODY_TOO_LARGE';
        err.statusCode = 413;
        if (typeof stream.destroy === 'function') stream.destroy();
        finish(err);
        return;
      }
      chunks.push(buf);
    }
    function onEnd() {
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      finish(null, Buffer.concat(chunks, size));
    }
    function onError(err) {
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      finish(err);
    }
    function onClose() {
      if (!stream.readableEnded && !settled) {
        const err = new Error('stream closed before completion');
        err.code = 'ERR_STREAM_PREMATURE_CLOSE';
        finish(err);
      }
    }
    function cleanup() {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    }
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

function canWriteResponse(res) {
  return Boolean(res && !res.headersSent && !res.writableEnded && !res.destroyed);
}

function writeJsonError(res, status, payload) {
  if (!canWriteResponse(res)) return false;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

module.exports = {
  ...sse,
  ...lifecycle,
  applyAuth,
  canWriteResponse,
  configureLongLivedServer,
  contentText,
  DEFAULT_MAX_BODY_BYTES,
  forwardHeaders,
  headerValue,
  parseListenPort,
  parsePositiveNumber,
  readBoundedBody,
  requestToken,
  stripHopHeaders,
  writeJsonError,
};
