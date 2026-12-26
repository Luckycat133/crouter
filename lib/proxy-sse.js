'use strict';

const { StringDecoder } = require('string_decoder');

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
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let previousEndedWithCR = false;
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
      if (chunk === null || chunk === undefined) return;
      let text = Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)
        ? decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        : String(chunk);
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
      const tail = decoder.end();
      if (tail) {
        const skipLF = previousEndedWithCR && tail.startsWith('\n');
        previousEndedWithCR = tail.endsWith('\r');
        buffer += (skipLF ? tail.slice(1) : tail).replace(/\r\n?/g, '\n');
      }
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
    createSseDataParser,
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
  createSseDataParser,
  formatUpstreamError,
  parseUpstreamError,
  startSseHeartbeat,
  writeSseEvent,
};
