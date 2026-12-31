'use strict';

// Anthropic error normalization and SSE framing/heartbeat/parsing primitives.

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
      const fields = explicitErrorFields(JSON.parse(trimmed));
      if (fields.type) type = fields.type;
      if (fields.detail) detail = fields.detail;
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
  response.write(`: ${comment}\n\n`);
  let timer = setInterval(() => {
    if (!response.destroyed && !response.writableEnded && canWrite()) {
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

function createSseDataParser(onData, onError, onDone) {
  let buffer = '';
  let previousEndedWithCR = false;
  function emitPayload(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return true;
    if (trimmed === '[DONE]') {
      if (onDone) onDone();
      return true;
    }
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
    if (!joined || joined === '[DONE]') {
      emitPayload(joined);
      return;
    }
    try {
      onData(JSON.parse(joined));
    } catch (_) {
      for (const item of dataLines) emitPayload(item);
    }
  }
  return {
    push(chunk) {
      let text = String(chunk);
      if (!text) return;
      // A terminal CR is already a line ending. Consume its optional LF even
      // if it arrives in the next transport chunk; it is not a blank SSE line.
      const skipLF = previousEndedWithCR && text.startsWith('\n');
      previousEndedWithCR = text.endsWith('\r');
      if (skipLF) text = text.slice(1);
      buffer += text.replace(/\r\n?/g, '\n');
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
    anthropicErrorType,
    createSseFrameBoundary,
    createSseDataParser,
    formatEmbeddedUpstreamError,
    formatUpstreamError,
    parseUpstreamError,
    startSseHeartbeat,
    writeAnthropicError,
    writeSseEvent,
  };
}

module.exports = {
  anthropicErrorType,
  createProxySse,
  createSseFrameBoundary,
  createSseDataParser,
  formatEmbeddedUpstreamError,
  formatUpstreamError,
  parseUpstreamError,
  startSseHeartbeat,
  writeSseEvent,
};
