#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import codec from './anthropic-openai-codec.js';
import { applyToolLoopGuard } from './tool-loop-guard.mjs';

const {
  DEFAULT_MAX_BODY_BYTES,
  collectUpstreamBody,
  configureLongLivedServer,
  consumeUpstreamBody,
  createRequestScope,
  createSseBodyReader,
  createSseDataParser,
  formatEmbeddedUpstreamError,
  readBoundedBody,
  readUpstreamError,
  startSseHeartbeat,
  writeAnthropicError,
  writeJsonError,
} = proxyCommon;

export const {
  anthropicStream,
  anthropicUsage,
  convertMessages,
  convertToolChoice,
  isAllowedModel,
  resolveMlxConfig,
  toAnthropic,
  toOpenAI,
} = codec;

function sendUpstream(config, body, signal, onResponse, onError) {
  const payload = Buffer.from(JSON.stringify(body));
  const request = http.request({
    host: config.upstreamHost,
    port: config.upstreamPort,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
    signal,
  }, onResponse);
  request.on('error', onError);
  request.end(payload);
  return request;
}

export function createMlxAdapterServer(config) {
  function handleMessages(clientResponse, request, effectiveConfig, scope) {
    const streaming = request.stream === true;
    // Inspect the original turns before conversion folds tool results into
    // text or adds a synthetic user message. Keep normal model/effort checks.
    const guard = applyToolLoopGuard(request);
    const converted = toOpenAI(guard.payload || request, effectiveConfig);
    if (guard.action === 'break') {
      const message = {content: guard.message};
      if (streaming) {
        clientResponse.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
        const output = anthropicStream(clientResponse, `msg_${Date.now()}`, config.model);
        output.consume({choices: [{delta: message, finish_reason: 'stop'}]});
        output.finish();
      } else {
        clientResponse.writeHead(200, {'content-type': 'application/json'});
        clientResponse.end(JSON.stringify(toAnthropic({choices: [{message, finish_reason: 'stop'}]}, config.model)));
      }
      return;
    }
    let stopHeartbeat = () => {};
    let settled = false;

    const fail = (message, status = 502, type, headers) => {
      if (settled || scope.stopped()) {
        stopHeartbeat();
        return;
      }
      settled = true;
      stopHeartbeat();
      writeAnthropicError(clientResponse, { status, type, message, streaming, headers });
    };

    if (streaming) {
      stopHeartbeat = startSseHeartbeat(
        clientResponse,
        'x-crouter-mlx-heartbeat',
        'crouter-mlx-heartbeat',
        config.heartbeatMs,
      );
      scope.signal.addEventListener('abort', stopHeartbeat, { once: true });
    }

    const receive = (upstreamResponse) => {
      if (!scope.trackResponse(upstreamResponse)) { stopHeartbeat(); return; }
      const upstreamStatus = upstreamResponse.statusCode || 500;
      const failFormatted = (formatted, headers = upstreamResponse.headers) =>
        fail(formatted.message, formatted.status, formatted.type, headers);
      if (upstreamStatus >= 400) {
        readUpstreamError(upstreamResponse, clientResponse, scope, 'MLX', upstreamStatus, failFormatted);
        return;
      }

      if (!streaming) {
        collectUpstreamBody(upstreamResponse, clientResponse, scope, {
          maxBytes: DEFAULT_MAX_BODY_BYTES,
          onOverflow: () => fail('Invalid MLX response: JSON body too large'),
          onInterrupted: () => fail('MLX response interrupted before completion'),
          onComplete(body) {
            const rawText = body.toString('utf8').trim();
            if (!rawText) { fail('Empty MLX response'); return; }
            try {
              const packet = JSON.parse(rawText);
              const embeddedError = formatEmbeddedUpstreamError('MLX', packet);
              if (embeddedError) { failFormatted(embeddedError); return; }
              const message = packet?.choices?.[0]?.message;
              if (!Array.isArray(packet?.choices) || !message || typeof message !== 'object' || Array.isArray(message)) {
                fail('Invalid MLX response: missing completion message'); return;
              }
              const anthropicPayload = toAnthropic(packet, config.model);
              const body = JSON.stringify(anthropicPayload);
              settled = true;
              clientResponse.writeHead(200, { 'content-type': 'application/json' });
              clientResponse.end(body);
            } catch (error) { fail(`Invalid MLX response: ${error.message}`); }
          },
        });
        return;
      }

      let output, parser;
      function beginSse() {
        output = anthropicStream(clientResponse, `msg_${Date.now()}`, config.model, {
          onTerminal() { settled = true; stopHeartbeat(); },
        });
        parser = createSseDataParser(
          packet => { output.consume(packet); return !output.isDone(); },
          error => {
            const detail = error.code === 'ERR_SSE_FRAME_TOO_LARGE' ? 'frame too large' :
              error.code === 'ERR_SSE_PACKET_HANDLER' ? 'invalid completion data' : 'malformed JSON';
            if (!scope.stopped()) output.fail(`Invalid MLX stream packet: ${detail}`);
            return false;
          },
          () => output.finish(),
        );
      }
      const reader = createSseBodyReader({
        label: 'MLX', signal: scope.signal, emptyMessage: 'MLX stream ended before generation completed',
        onSseChunk(chunk) {
          if (!output) beginSse();
          return parser.push(chunk) && !output.isDone();
        },
        onSseEnd() {
          parser.flush();
          output.finishAtEof();
        },
        onError(error) { failFormatted(error); upstreamResponse.destroy(); },
      });
      consumeUpstreamBody(upstreamResponse, clientResponse, scope, {
        onData: chunk => reader.push(chunk),
        onEnd: () => reader.finish(),
        onInterrupted() {
          reader.stop(); parser?.stop();
          const reason = 'MLX stream interrupted before completion';
          if (output) output.fail(reason);
          else fail(reason);
        },
      });
    };
    try {
      const upstreamRequest = sendUpstream(config, converted, scope.signal, receive, error => fail(error.message));
      scope.trackRequest(upstreamRequest);
    } catch (error) { fail(error.message); }
  }

  return http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        service: 'crouter-mlx-anthropic-adapter',
        upstream: `${config.upstreamHost}:${config.upstreamPort}`,
        model: config.model,
        upstream_model: config.upstreamModel || config.model,
        inherit_defaults: config.inheritDefaults,
        heartbeat_ms: config.heartbeatMs,
      }));
      return;
    }
    if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages')) {
      request.resume();
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }
    const scope = createRequestScope(request, response);
    readBoundedBody(request, {isStopped: scope.stopped}).then(body => {
      if (scope.stopped() || body === null) return;
      const parsed = JSON.parse(body.toString('utf8'));
      const effectiveConfig = codec.withRuntimeModelPolicy(config);
      if (!isAllowedModel(parsed.model, effectiveConfig)) {
        writeJsonError(response, 400, {error: `MLX adapter only accepts model ${config.model}`});
        return;
      }
      handleMessages(response, parsed, effectiveConfig, scope);
    }).catch(error => {
      if (scope.stopped()) return;
      const tooLarge = error.code === 'ERR_BODY_TOO_LARGE';
      writeJsonError(response, tooLarge ? 413 : 400, {
        error: tooLarge ? 'Request body too large' : `Invalid request: ${error.message}`,
      });
    });
  });
}

const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === selfPath) {
  const config = resolveMlxConfig();
  const server = configureLongLivedServer(createMlxAdapterServer(config), 'MLX adapter error');
  server.listen(config.listenPort, config.listenHost, () => {
    process.stdout.write(`MLX Anthropic adapter listening on http://${config.listenHost}:${server.address().port}\n`);
  });
}
