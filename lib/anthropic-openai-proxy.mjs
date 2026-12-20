#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import codec from './anthropic-openai-codec.js';

const {
  canWriteResponse,
  configureLongLivedServer,
  createRequestScope,
  createSseDataParser,
  DEFAULT_MAX_BODY_BYTES,
  formatUpstreamError,
  parseUpstreamError,
  readBoundedBody,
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
    const converted = toOpenAI(request, effectiveConfig);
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
            if (packet?.error) {
              // Some compatible providers encode a backend failure in HTTP 200.
              const rawCode = Number(packet.error?.code) || Number(packet.error?.status);
              const status = Number.isInteger(rawCode) && rawCode >= 400 && rawCode <= 599 ? rawCode : 502;
              const { detail, type } = parseUpstreamError(rawText, status);
              fail(`MLX error: ${detail}`, status, type, upstreamResponse.headers);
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

      const output = anthropicStream(clientResponse, `msg_${Date.now()}`, config.model);
      const parser = createSseDataParser(
        (packet) => output.consume(packet),
        () => {
          // A missing frame can change the answer. Do not continue with the next delta.
          if (output.isDone() || scope.stopped()) return;
          settled = true;
          stopHeartbeat();
          output.fail('Invalid MLX stream packet: malformed JSON', 502);
          upstreamResponse.destroy();
        },
      );
      const onUpstreamData = (chunk) => {
        if (!scope.stopped() && !output.isDone()) parser.push(chunk);
      };
      const onUpstreamError = (error) => abortStream(error.message);
      const cleanupUpstreamListeners = () => {
        scope.signal.removeEventListener('abort', stopHeartbeat);
        if (typeof upstreamResponse.off === 'function') {
          upstreamResponse.off('data', onUpstreamData);
          upstreamResponse.off('error', onUpstreamError);
        } else {
          upstreamResponse.removeListener('data', onUpstreamData);
          upstreamResponse.removeListener('error', onUpstreamError);
        }
      };
      const abortStream = (reason) => {
        cleanupUpstreamListeners();
        if (settled || scope.stopped()) {
          stopHeartbeat();
          return;
        }
        settled = true;
        parser.flush();
        stopHeartbeat();
        output.fail(reason, 502);
      };
      upstreamResponse.setEncoding('utf8');
      upstreamResponse.on('data', onUpstreamData);
      upstreamResponse.once('end', () => {
        cleanupUpstreamListeners();
        if (settled || scope.stopped()) return;
        settled = true;
        parser.flush();
        stopHeartbeat();
        output.finish();
      });
      upstreamResponse.once('aborted', () => abortStream('MLX stream interrupted before completion'));
      upstreamResponse.once('close', () => {
        if (!upstreamResponse.complete) abortStream('MLX stream interrupted before completion');
      });
      upstreamResponse.on('error', onUpstreamError);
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
    readBoundedBody(request, { maxBytes: DEFAULT_MAX_BODY_BYTES, isStopped: scope.stopped })
      .then((body) => {
        if (scope.stopped() || body === null) return;
        try {
          const parsed = JSON.parse(body.toString('utf8'));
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
      })
      .catch((error) => {
        if (scope.stopped() || !canWriteResponse(response)) return;
        const isTooLarge = error && error.code === 'ERR_BODY_TOO_LARGE';
        const status = isTooLarge ? 413 : 400;
        writeJsonError(response, status, {
          error: isTooLarge ? 'Request body too large' : `Invalid request: ${error.message}`,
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
