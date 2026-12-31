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

// Fixed-size pages bound both bytes and object overhead for arbitrarily
// fragmented bodies. A one-byte-per-chunk sender cannot retain millions of
// separate Buffer objects while remaining under the advertised byte limit.
function createBoundedBuffer(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('invalid buffer byte limit');
  const PAGE_BYTES = 64 * 1024;
  let pages = [], tail = null, tailBytes = 0, size = 0;
  function clear() { pages = []; tail = null; tailBytes = 0; size = 0; }
  return {
    append(value) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (chunk.length > maxBytes - size) return false;
      let offset = 0;
      while (offset < chunk.length) {
        if (!tail) { tail = Buffer.allocUnsafe(Math.min(PAGE_BYTES, maxBytes - size)); tailBytes = 0; }
        const count = Math.min(tail.length - tailBytes, chunk.length - offset);
        chunk.copy(tail, tailBytes, offset, offset + count);
        tailBytes += count; offset += count; size += count;
        if (tailBytes === tail.length) { pages.push(tail); tail = null; tailBytes = 0; }
      }
      return true;
    },
    take() {
      if (tailBytes) pages.push(tail.subarray(0, tailBytes));
      const result = Buffer.concat(pages, size);
      clear();
      return result;
    },
    clear,
    get size() { return size; },
  };
}

// Coalesce small text fragments into flat batches rather than retaining a
// per-delta array entry or a concatenation rope for every generated token.
// Callers enforce a cumulative byte bound before appending.
function createTextBuffer() {
  let groups = [], parts = [];
  function clear() { groups = []; parts = []; }
  return {
    append(text) {
      if (!text) return;
      parts.push(text);
      if (parts.length >= 256) { groups.push(parts.join('')); parts = []; }
    },
    take() { const result = groups.concat(parts).join(''); clear(); return result; },
    clear,
  };
}

function readBoundedBody(stream, { maxBytes = DEFAULT_MAX_BODY_BYTES, isStopped } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return Promise.reject(new RangeError('maxBytes must be a non-negative safe integer'));
  }
  return new Promise((resolve, reject) => {
    const buffer = createBoundedBuffer(maxBytes);
    let settled = false;
    let sawEnd = false;
    let exceededMaxBytes = false;
    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      buffer.clear();
      if (err) reject(err);
      else resolve(value);
    }
    function onData(chunk) {
      if (settled) return;
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      if (!buffer.append(chunk)) {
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
    }
    function onEnd() {
      sawEnd = true;
      if (isStopped && isStopped()) {
        finish(null, null);
        return;
      }
      finish(null, buffer.take());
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
      if (isStopped && isStopped()) { finish(null, null); return; }
      // HTTP framing may be complete before the consumer has read every
      // buffered byte. Only an actual readable end proves a full body.
      if (!sawEnd && !stream.readableEnded) {
        const err = new Error('stream closed before completion');
        err.code = 'ERR_STREAM_PREMATURE_CLOSE';
        finish(err);
      } else {
        finish(null, buffer.take());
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

function configureLongLivedServer(server, errorPrefix, {manageSignals=true}={}) {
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
  if(manageSignals)for (const signal of ['SIGINT', 'SIGTERM']) {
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
  createBoundedBuffer,
  createTextBuffer,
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
