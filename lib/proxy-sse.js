'use strict';

// Anthropic error normalization and SSE framing/heartbeat/parsing primitives.
const {StringDecoder} = require('node:string_decoder');
const {createBoundedBuffer, createTextBuffer} = require('./http-proxy-utils.js');
const {collectUpstreamBody} = require('./proxy-lifecycle.js');

const MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_WAIT_MS = 5000;
const MAX_SSE_FRAME_BYTES = 16 * 1024 * 1024;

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

function anthropicErrorType(status) {
  return ANTHROPIC_ERROR_TYPES.get(Number(status)) || 'api_error';
}

function explicitErrorFields(packet) {
  const nonempty = value => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  if (!packet || typeof packet !== 'object') return {};
  return {
    type: nonempty(packet.error?.type),
    detail: nonempty(packet.error?.message) || nonempty(packet.error) || nonempty(packet.message),
  };
}

function reportedHttpStatus(value) {
  if (typeof value === 'string') {
    if (!/^\d{3}$/.test(value.trim())) return undefined;
    value = Number(value);
  }
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

// OpenAI-compatible backends can report a logical error inside HTTP 200.
// A symbolic/out-of-range code must not hide a valid status elsewhere.
function formatEmbeddedUpstreamError(label, packet) {
  if (!packet?.error) return null;
  const reported = [
    packet.error?.code, packet.error?.status, packet.error?.status_code,
    packet.code, packet.status, packet.status_code,
  ].map(reportedHttpStatus).find(status => status !== undefined);
  const status = reported ?? 502;
  const fields = explicitErrorFields(packet);
  const detail = fields.detail || 'upstream returned an error without a message';
  return {
    status,
    type: fields.type || anthropicErrorType(status),
    // This is a reported logical status, not necessarily the HTTP status.
    // Never dump the entire embedded packet, which may contain private fields.
    message: `${label} error: ${detail}${reported === undefined ? '' : ` (reported status ${reported})`}`,
  };
}

function parseUpstreamError(rawBody, status = 502) {
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const trimmed = text.trim();
  let detail = trimmed;
  let type = anthropicErrorType(status);
  if (trimmed) {
    try {
      const packet = JSON.parse(trimmed);
      const fields = explicitErrorFields(packet);
      if (fields.type) type = fields.type;
      if (fields.detail) detail = fields.detail;
      else if (packet && typeof packet === 'object') detail = 'upstream returned an error without a message';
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

// An actual HTTP error already has its transport status. Retain Retry-After
// and any complete bounded diagnostic; do not echo a partial JSON object or
// keep accumulating an error body that never ends.
function readUpstreamError(upstream, client, scope, label, status, deliver) {
  const emit = raw => deliver(formatUpstreamError(label, status, raw), upstream.headers);
  return collectUpstreamBody(upstream, client, scope, {
    maxBytes: MAX_DIAGNOSTIC_BYTES,
    timeoutMs: MAX_DIAGNOSTIC_WAIT_MS,
    onComplete: emit,
    onOverflow: () => emit('upstream diagnostic too large'),
    onTimeout: () => emit('upstream diagnostic timed out'),
    onInterrupted: () => emit('upstream diagnostic interrupted before completion'),
  });
}

function writeSseEvent(response, name, data) {
  if (!response.destroyed && !response.writableEnded) {
    return response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  return false;
}

// Track framing on raw bytes (never decode/re-encode a passthrough message).
// Blank lines terminate SSE events. A CR at the end of a chunk may still be
// part of CRLF, so it does not authorize insertion until resolved.
function createSseFrameBoundary() {
  let lineHasContent = false;
  let atFrameBoundary = true;
  let pendingCR = false;

  return {
    observe(chunk) {
      for (const byte of chunk) {
        if (pendingCR) {
          pendingCR = false;
          if (byte === 10) continue; // LF belonging to the preceding CR
        }
        if (byte === 10 || byte === 13) {
          atFrameBoundary = !lineHasContent;
          lineHasContent = false;
          pendingCR = byte === 13;
        } else {
          lineHasContent = true;
          atFrameBoundary = false;
        }
      }
    },
    canWriteHeartbeat: () => atFrameBoundary && !pendingCR,
  };
}

function startSseHeartbeat(response, headerName, comment, intervalMs, canWrite = () => true) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    [headerName]: '1',
  });
  response.flushHeaders();
  function beat() {
    if (!response.destroyed && !response.writableEnded && !response.writableNeedDrain && canWrite()) {
      response.write(`: ${comment}\n\n`);
    }
  }
  let timer = setInterval(beat, intervalMs);
  timer.unref();
  function stopHeartbeat() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
      response.removeListener('finish', stopHeartbeat);
      response.removeListener('close', stopHeartbeat);
    }
  }
  response.once('finish', stopHeartbeat);
  response.once('close', stopHeartbeat);
  if (response.destroyed || response.writableEnded) stopHeartbeat();
  else beat();
  return stopHeartbeat;
}

// Both adapters commit heartbeat headers before the backend is ready. Route
// bounded ordinary JSON to an error instead of mixing it into the event body.
// SSE is delivered as original Buffer chunks (the relay must not re-encode).
function createSseBodyReader({label, emptyMessage, signal, onSseChunk, onSseEnd, onError}) {
  const decoder = new StringDecoder('utf8');
  const names = ['data', 'event', 'id', 'retry'];
  let mode = null, sawContent = false, firstText = true;
  let field = '', possibleField = true, suspectedNonSse = false;
  let stopped = false, timer;
  const pending = createBoundedBuffer(MAX_DIAGNOSTIC_BYTES);
  function stopTimer() { clearTimeout(timer); timer = undefined; }
  function stop() {
    stopped = true; pending.clear();
    stopTimer(); signal?.removeEventListener('abort', stop);
  }
  signal?.addEventListener('abort', stop, {once: true});
  if (signal?.aborted) stop();
  function emitError(message, formatted = {}) {
    stop();
    onError({status: 502, ...formatted, message});
  }
  function inspect(text) {
    if (!text) return null;
    if (firstText) { firstText = false; text = text.replace(/^\uFEFF/, ''); }
    if (!sawContent) {
      const first = text.trimStart()[0];
      sawContent = Boolean(first);
      if (first === '{' || first === '[') return 'json';
    }
    // Require an actual SSE field/comment at a line start, not just a
    // non-JSON byte. Ignored preamble fields and partial prefixes are kept.
    for (const char of text) {
      if (char === '\r' || char === '\n') {
        if (possibleField && names.includes(field)) return 'sse';
        field = ''; possibleField = true;
      } else if (possibleField) {
        field += char;
        if (field === ':' || names.some(name => field === name + ':')) return 'sse';
        if (!names.some(name => name.startsWith(field))) {
          if (field.trim()) suspectedNonSse = true;
          field = ''; possibleField = false;
        }
      } else if (char.trim()) suspectedNonSse = true;
    }
    return null;
  }
  return {
    push(chunk) {
      if (stopped) return false;
      if (mode === 'sse') {
        if (onSseChunk(chunk) === false) { stop(); return false; }
        return true;
      }
      if (mode === null) mode = inspect(decoder.write(chunk));
      if (mode === 'sse') {
        stopTimer();
        const prefix = pending.take();
        if ((prefix.length && onSseChunk(prefix) === false) || onSseChunk(chunk) === false) {
          stop(); return false;
        }
        return true;
      }
      if (!pending.append(chunk)) {
        emitError(`Invalid ${label} stream: oversized non-SSE response`);
        return false;
      }
      if ((mode === 'json' || suspectedNonSse) && timer === undefined) {
        // No deadline on backend silence or valid event data: only an
        // already-started non-SSE diagnostic has a finite collection time.
        timer = setTimeout(() => emitError(`Invalid ${label} stream: non-SSE response timed out`), MAX_DIAGNOSTIC_WAIT_MS);
        timer.unref();
      }
      return true;
    },
    finish() {
      if (stopped) return;
      if (mode === 'sse') { stop(); onSseEnd(); return; }
      if (mode === 'json') {
        let packet;
        try { packet = JSON.parse(pending.take().toString('utf8').trim()); }
        catch { emitError(`Invalid ${label} stream: malformed JSON rather than SSE`); return; }
        const embedded = formatEmbeddedUpstreamError(label, packet);
        if (embedded) emitError(embedded.message, embedded);
        else emitError(`Invalid ${label} stream: upstream returned JSON rather than SSE`);
      } else emitError(sawContent ? `Invalid ${label} stream: upstream returned non-SSE response` : emptyMessage);
    },
    stop,
  };
}

// Incremental parser: retain only an unfinished event, account for UTF-8
// bytes, and never re-scan an ever-growing string on every transport chunk.
// Generic callers may recover from syntax errors; returning false from a
// callback stops parsing. A configured [DONE] callback is always terminal.
function createSseDataParser(onData, onError, onDone, {maxFrameBytes = MAX_SSE_FRAME_BYTES} = {}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new RangeError('invalid SSE frame limit');
  const decoder = new StringDecoder('utf8');
  const frame = createTextBuffer();
  let frameBytes = 0;
  let pendingLF = false, previousEndedWithCR = false, firstText = true, stopped = false;
  function clearFrame() { frame.clear(); frameBytes = 0; }
  function stop() { stopped = true; clearFrame(); pendingLF = false; }
  function report(error, raw, fatal = false) {
    const result = onError?.(error, raw);
    if (fatal || result === false) stop();
    return !stopped;
  }
  function append(part) {
    if (!part) return true;
    frameBytes += Buffer.byteLength(part);
    if (frameBytes > maxFrameBytes) {
      const error = new Error('SSE frame exceeds maximum size');
      error.code = 'ERR_SSE_FRAME_TOO_LARGE';
      return report(error, undefined, true);
    }
    frame.append(part);
    return true;
  }
  function deliver(packet, raw) {
    // A callback failure is not a JSON parse failure and must never trigger
    // the legacy batched-line fallback (which could replay a partial delta).
    try { if (onData(packet) === false) stop(); }
    catch (cause) {
      const error = new Error('SSE packet handler failed', {cause});
      error.code = 'ERR_SSE_PACKET_HANDLER';
      report(error, raw, true);
    }
  }
  function emitPayload(raw) {
    const trimmed = raw.trim();
    if (!trimmed || stopped) return;
    if (trimmed === '[DONE]') {
      if (onDone) { stop(); onDone(); }
      return;
    }
    let packet;
    try { packet = JSON.parse(trimmed); }
    catch (error) { report(error, trimmed); return; }
    deliver(packet, trimmed);
  }
  function eachDataLine(text, visit) {
    // Do not allocate an array entry per newline in a giant event. On a
    // legacy batched-lines frame we can walk the original bounded text again.
    for (let start = 0; start < text.length && !stopped;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      if (text.startsWith('data:', start)) {
        const dataStart = start + 5;
        visit(text.slice(text[dataStart] === ' ' ? dataStart + 1 : dataStart, end));
      }
      start = end + 1;
    }
  }
  function consumeFrame() {
    const text = frame.take();
    frameBytes = 0;
    const payload = createTextBuffer();
    let count = 0;
    eachDataLine(text, line => {
      if (count++) payload.append('\n');
      payload.append(line);
    });
    if (!count) return;
    const joined = payload.take().trim();
    if (count === 1 || !joined || joined === '[DONE]') { emitPayload(joined); return; }
    // SSE concatenates data fields with LF. Some compatible backends instead
    // batch independent JSON lines, so fall back only after a syntax failure.
    let packet;
    try { packet = JSON.parse(joined); }
    catch { eachDataLine(text, emitPayload); return; }
    deliver(packet, joined);
  }
  function feed(text) {
    if (!text || stopped) return;
    if (firstText) { firstText = false; text = text.replace(/^\uFEFF/, ''); }
    if (!text) return;
    const skipLF = previousEndedWithCR && text.startsWith('\n');
    previousEndedWithCR = text.endsWith('\r');
    if (skipLF) text = text.slice(1);
    text = text.replace(/\r\n?/g, '\n');
    if (!text) return;
    let offset = 0;
    // A single LF at the end of the previous chunk may become half of the
    // delimiter. Hold it separately so the bound is independent of splits.
    if (pendingLF) {
      pendingLF = false;
      if (text.startsWith('\n')) { consumeFrame(); offset = 1; }
      else if (!append('\n')) return;
    }
    while (!stopped) {
      const boundary = text.indexOf('\n\n', offset);
      if (boundary < 0) break;
      if (!append(text.slice(offset, boundary))) return;
      consumeFrame();
      offset = boundary + 2;
    }
    if (!stopped && offset < text.length) {
      let tail = text.slice(offset);
      if (tail.endsWith('\n')) { pendingLF = true; tail = tail.slice(0, -1); }
      append(tail);
    }
  }
  return {
    push(chunk) {
      if (!stopped) feed(Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk));
      return !stopped;
    },
    flush() {
      if (stopped) return;
      feed(decoder.end());
      if (stopped) return;
      if (pendingLF && !append('\n')) return;
      if (frameBytes) consumeFrame();
      stop();
    },
    stop,
  };
}

function createProxySse({ headerValue }) {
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

  return {
    MAX_DIAGNOSTIC_BYTES,
    MAX_DIAGNOSTIC_WAIT_MS,
    MAX_SSE_FRAME_BYTES,
    anthropicErrorType,
    createSseBodyReader,
    createSseFrameBoundary,
    createSseDataParser,
    formatEmbeddedUpstreamError,
    formatUpstreamError,
    parseUpstreamError,
    readUpstreamError,
    startSseHeartbeat,
    writeAnthropicError,
    writeSseEvent,
  };
}

module.exports = {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTIC_WAIT_MS,
  MAX_SSE_FRAME_BYTES,
  anthropicErrorType,
  createProxySse,
  createSseBodyReader,
  createSseFrameBoundary,
  createSseDataParser,
  formatEmbeddedUpstreamError,
  formatUpstreamError,
  parseUpstreamError,
  readUpstreamError,
  startSseHeartbeat,
  writeSseEvent,
};
