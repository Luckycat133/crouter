'use strict';

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'transfer-encoding',
  'trailer',
]);

const STRIPPED_HEADERS = new Set([
  'host',
  'authorization',
  'x-api-key',
  'anthropic-auth-token',
  'connection',
  'proxy-connection',
]);

function isSafeObjectKey(key) {
  return typeof key === 'string' && !DANGEROUS_OBJECT_KEYS.has(key);
}

function hasOwnSafe(obj, key) {
  if (!obj || typeof obj !== 'object') return false;
  if (!isSafeObjectKey(key)) return false;
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sanitizeParsedValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedValue(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const clean = {};
  for (const [key, val] of Object.entries(value)) {
    if (!isSafeObjectKey(key)) continue;
    clean[key] = sanitizeParsedValue(val);
  }
  return clean;
}

function safeJsonParse(raw) {
  const parsed = JSON.parse(raw);
  return sanitizeParsedValue(parsed);
}

function headerValue(headers, lowerName) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const fetched = headers.get(lowerName);
    return fetched === null ? undefined : fetched;
  }
  let raw = hasOwnSafe(headers, lowerName) ? headers[lowerName] : undefined;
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
    if (value !== undefined && isSafeObjectKey(name) && !HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      result[name] = value;
    }
  }
  for (const [name, value] of Object.entries(overrides || {})) {
    if (isSafeObjectKey(name)) result[name] = value;
  }
  return result;
}

function forwardHeaders(source, dropContentLength) {
  const headers = {};
  for (const [name, value] of Object.entries(source || {})) {
    if (!isSafeObjectKey(name)) continue;
    const lower = name.toLowerCase();
    if (STRIPPED_HEADERS.has(lower)) continue;
    if (dropContentLength && (lower === 'content-length' || lower === 'transfer-encoding')) continue;
    headers[name] = value;
  }
  return headers;
}

function readBoundedBody(stream, { maxBytes = DEFAULT_MAX_BODY_BYTES, isStopped } = {}) {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return Promise.reject(new RangeError('maxBytes must be a non-negative finite number'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let sawEnd = false;
    let exceededMaxBytes = false;
    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    }
    function onData(chunk) {
      if (settled) return;
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        chunks.length = 0;
        exceededMaxBytes = true;
        const err = new Error(`request body exceeds maximum size of ${maxBytes} bytes`);
        err.code = 'ERR_BODY_TOO_LARGE';
        err.statusCode = 413;
        // Pause incoming reads without destroying the underlying socket before
        // the caller writes an HTTP 413 response with `Connection: close`.
        if (typeof stream.pause === 'function') stream.pause();
        finish(err);
        return;
      }
      chunks.push(buf);
    }
    function onEnd() {
      sawEnd = true;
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
      if (settled || exceededMaxBytes) return;
      const streamEnded = Boolean(sawEnd || stream.readableEnded || stream.complete);
      if (!streamEnded || (size === 0 && !sawEnd && !stream.readableEnded)) {
        const err = new Error('stream closed before completion');
        err.code = 'ERR_STREAM_PREMATURE_CLOSE';
        finish(err);
      } else {
        finish(null, Buffer.concat(chunks, size));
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
  const headers = status === 413
    ? { 'content-type': 'application/json', connection: 'close' }
    : { 'content-type': 'application/json' };
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
  if (status === 413 && typeof res.once === 'function') {
    res.once('finish', () => {
      const timer = setTimeout(() => {
        if (res.socket && !res.socket.destroyed) res.socket.destroy();
      }, 50);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }
  return true;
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

module.exports = {
  DANGEROUS_OBJECT_KEYS,
  DEFAULT_MAX_BODY_BYTES,
  HOP_BY_HOP_HEADERS,
  STRIPPED_HEADERS,
  canWriteResponse,
  configureLongLivedServer,
  forwardHeaders,
  hasOwnSafe,
  headerValue,
  isSafeObjectKey,
  readBoundedBody,
  requestToken,
  safeJsonParse,
  stripHopHeaders,
  writeJsonError,
};
