#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import codec from './anthropic-openai-codec.js';
import { applyToolLoopGuard } from './tool-loop-guard.mjs';

// Bound the diagnostic fallback when a streaming backend sends a non-SSE body.
const MAX_NON_SSE_BYTES = 1024 * 1024;

const {
  configureLongLivedServer,
  createRequestScope,
  createSseDataParser,
  formatEmbeddedUpstreamError,
  formatUpstreamError,
  startSseHeartbeat,
  writeAnthropicError,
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

    const upstreamRequest = sendUpstream(config, converted, scope.signal, (upstreamResponse) => {
      scope.upstreamResponses.add(upstreamResponse);
      upstreamResponse.once('close', () => scope.upstreamResponses.delete(upstreamResponse));
      if (scope.stopped()) {
        stopHeartbeat();
        upstreamResponse.destroy();
        return;
      }

      const upstreamStatus = upstreamResponse.statusCode || 500;
      if (upstreamStatus >= 400) {
        const chunks = [];
        const emitError = () => {
          const formatted = formatUpstreamError('MLX', upstreamStatus, Buffer.concat(chunks));
          fail(formatted.message, formatted.status, formatted.type, upstreamResponse.headers);
        };
        upstreamResponse.on('data', (chunk) => { if (!scope.stopped()) chunks.push(chunk); });
        upstreamResponse.once('end', emitError);
        upstreamResponse.once('aborted', emitError);
        upstreamResponse.once('close', () => { if (!upstreamResponse.complete) emitError(); });
        upstreamResponse.on('error', (error) => fail(error.message));
        return;
      }

      if (!streaming) {
        const chunks = [];
        upstreamResponse.on('data', (chunk) => { if (!scope.stopped()) chunks.push(chunk); });
        upstreamResponse.once('end', () => {
          if (settled || scope.stopped()) return;
          const rawText = Buffer.concat(chunks).toString('utf8').trim();
          if (!rawText) {
            fail('Empty MLX response');
            return;
          }
          try {
            const packet = JSON.parse(rawText);
            const embeddedError = formatEmbeddedUpstreamError('MLX', packet);
            if (embeddedError) {
              fail(embeddedError.message, embeddedError.status, embeddedError.type, upstreamResponse.headers);
              return;
            }
            const message = packet?.choices?.[0]?.message;
            if (!Array.isArray(packet?.choices) || !message || typeof message !== 'object' || Array.isArray(message)) {
              fail('Invalid MLX response: missing completion message');
              return;
            }
            const anthropicPayload = toAnthropic(packet, config.model);
            settled = true;
            clientResponse.writeHead(200, { 'content-type': 'application/json' });
            clientResponse.end(JSON.stringify(anthropicPayload));
          } catch (error) {
            fail(`Invalid MLX response: ${error.message}`);
          }
        });
        const interrupted = () => fail('MLX response interrupted before completion');
        upstreamResponse.once('aborted', interrupted);
        upstreamResponse.once('close', () => { if (!upstreamResponse.complete) interrupted(); });
        upstreamResponse.on('error', (error) => fail(error.message));
        return;
      }

      // Do not invent a message_start for a backend returning a normal JSON
      // error to a stream request. Some compatible servers also mislabel valid
      // SSE as JSON, so classify the bytes rather than trusting Content-Type.
      let output = null;
      let parser = null;
      let mode = null;
      let pending = '';
      let pendingBytes = 0;

      function beginSse() {
        output = anthropicStream(clientResponse, `msg_${Date.now()}`, config.model);
        parser = createSseDataParser(
          (packet) => output.consume(packet),
          () => {
            // A missing frame can change the answer. Do not continue with the next delta.
            if (output.isDone() || scope.stopped()) return;
            settled = true;
            stopHeartbeat();
            output.fail('Invalid MLX stream packet: malformed JSON', 502);
            upstreamResponse.destroy();
          },
          () => {
            // [DONE] ends the protocol even when the HTTP connection stays open.
            if (output.isDone() || scope.stopped()) return;
            settled = true;
            stopHeartbeat();
            output.finish();
          },
        );
      }

      const abortStream = (reason) => {
        if (settled || scope.stopped()) {
          stopHeartbeat();
          return;
        }
        if (!output) {
          fail(reason);
          return;
        }
        settled = true;
        stopHeartbeat();
        output.fail(reason, 502);
      };
      upstreamResponse.setEncoding('utf8');
      upstreamResponse.on('data', (chunk) => {
        if (settled || scope.stopped() || output?.isDone()) return;
        if (mode === 'sse') {
          parser.push(chunk);
          return;
        }
        pending += chunk;
        pendingBytes += Buffer.byteLength(chunk);
        if (mode === null) {
          const first = pending.trimStart()[0];
          if (first === '{' || first === '[') mode = 'json';
          else if (first) {
            mode = 'sse';
            beginSse();
            const initial = pending;
            pending = '';
            parser.push(initial);
            return;
          }
        }
        if (pendingBytes > MAX_NON_SSE_BYTES) {
          fail('Invalid MLX stream: oversized non-SSE response');
        }
      });
      upstreamResponse.once('end', () => {
        if (settled || scope.stopped()) return;
        if (mode === 'json') {
          try {
            const embeddedError = formatEmbeddedUpstreamError('MLX', JSON.parse(pending.trim()));
            if (embeddedError) {
              fail(embeddedError.message, embeddedError.status, embeddedError.type, upstreamResponse.headers);
            } else {
              fail('Invalid MLX stream: upstream returned JSON rather than SSE');
            }
          } catch (_) {
            fail('Invalid MLX stream: malformed JSON rather than SSE');
          }
          return;
        }
        if (!output) {
          fail('MLX stream ended before generation completed');
          return;
        }
        settled = true;
        parser.flush();
        stopHeartbeat();
        output.finishAtEof();
      });
      upstreamResponse.once('aborted', () => abortStream('MLX stream interrupted before completion'));
      upstreamResponse.once('close', () => {
        if (!upstreamResponse.complete) abortStream('MLX stream interrupted before completion');
      });
      upstreamResponse.on('error', (error) => abortStream(error.message));
    }, (error) => fail(error.message));

    scope.upstreamRequests.add(upstreamRequest);
    upstreamRequest.once('close', () => scope.upstreamRequests.delete(upstreamRequest));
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
    const chunks = [];
    request.on('data', (chunk) => { if (!scope.stopped()) chunks.push(chunk); });
    request.on('end', () => {
      if (scope.stopped()) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const effectiveConfig = codec.withRuntimeModelPolicy(config);
        if (!isAllowedModel(parsed.model, effectiveConfig)) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: `MLX adapter only accepts model ${config.model}` }));
          return;
        }
        handleMessages(response, parsed, effectiveConfig, scope);
      } catch (error) {
        if (scope.stopped()) return;
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: `Invalid request: ${error.message}` }));
      }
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
