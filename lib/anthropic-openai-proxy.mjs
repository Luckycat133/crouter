#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import codec from './anthropic-openai-codec.js';

const {
  configureLongLivedServer,
  createRequestScope,
  createSseDataParser,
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
            // Some local backends return an error envelope with HTTP 200. Never
            // treat any accompanying stale choices as a successful completion.
            if (packet?.error) {
              const error = packet.error;
              const status = [error.code, error.status].find((value) =>
                (typeof value === 'string' || typeof value === 'number') && /^[45][0-9]{2}$/.test(value));
              const detail = typeof error === 'string' ? error : error.message;
              const message = typeof detail === 'string' && detail.trim() ? detail.trim() : 'upstream error';
              const type = typeof error.type === 'string' ? error.type.trim() : undefined;
              fail(`MLX error: ${message}`, status === undefined ? 502 : Number(status), type, upstreamResponse.headers);
              return;
            }
            const anthropicPayload = toAnthropic(packet, config.model);
            settled = true;
            clientResponse.writeHead(200, { 'content-type': 'application/json' });
            clientResponse.end(JSON.stringify(anthropicPayload));
          } catch (_) {
            // Parser exceptions can include raw message or tool argument excerpts.
            fail('Invalid MLX response');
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
        () => output.fail('Invalid MLX stream packet'),
      );
      const abortStream = (reason) => {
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
      upstreamResponse.on('data', (chunk) => {
        if (!scope.stopped() && !output.isDone()) parser.push(chunk);
      });
      upstreamResponse.once('end', () => {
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
