#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import ollamaCodec from './ollama-request-codec.js';
import localProtocol from './local-message-protocol.js';

const {
  configureLongLivedServer,
  consumeUpstreamBody,
  createRequestScope,
  createSseBodyReader,
  createSseFrameBoundary,
  readBoundedBody,
  readUpstreamError,
  startSseHeartbeat,
  stripHopHeaders,
  writeAnthropicError,
  writeJsonError,
} = proxyCommon;

export const {
  clampLocalEffort,
  dflashEffortVersion,
  downgradeImageBlocks,
  effortClampVersion,
  effortRewriteVersion,
  foldSystemMessages,
  imageFallbackVersion,
  normalizeDFlashEffort,
  normalizeOllamaRequest,
  resolveOllamaProxyConfig,
} = ollamaCodec;

function emitTelemetry(normalized) {
  if (normalized.systemFoldTelemetry) {
    process.stdout.write(`${JSON.stringify({ type: 'system_fold', ...normalized.systemFoldTelemetry })}\n`);
  }
  if (normalized.effortTelemetry) {
    process.stdout.write(`${JSON.stringify({ type: 'effort_rewrite', version: effortRewriteVersion, ...normalized.effortTelemetry, max_tokens: normalized.parsed?.max_tokens ?? null })}\n`);
  }
  if (normalized.imageTelemetry) {
    process.stdout.write(`${JSON.stringify({ type: 'image_fallback', version: imageFallbackVersion, ...normalized.imageTelemetry })}\n`);
  }
  if (normalized.effortClampTelemetry) {
    process.stdout.write(`${JSON.stringify({ type: 'effort_clamp', version: effortClampVersion, ...normalized.effortClampTelemetry })}\n`);
  }
}

export function createOllamaHeartbeatServer(config) {
  return http.createServer((clientRequest, clientResponse) => {
    if (clientRequest.method === 'GET' && clientRequest.url === '/health') {
      clientResponse.writeHead(200, { 'content-type': 'application/json' });
      clientResponse.end(JSON.stringify({
        ok: true,
        service: 'crouter-ollama-heartbeat',
        upstream: `${config.upstreamHost}:${config.upstreamPort}`,
        heartbeat_ms: config.heartbeatMs,
        effort_rewrite: effortRewriteVersion,
        effort_clamp: effortClampVersion,
        effort_cap: config.effortCap,
        dflash_effort_rewrite: dflashEffortVersion,
        system_order_models: config.systemOrderModels,
        image_fallback: imageFallbackVersion,
      }));
      return;
    }

    const scope = createRequestScope(clientRequest, clientResponse);
    readBoundedBody(clientRequest, {isStopped: scope.stopped}).then((incomingBody) => {
      if (scope.stopped() || incomingBody === null) return;
      const normalized = normalizeOllamaRequest(incomingBody, clientRequest.method, clientRequest.url, config);
      const body = normalized.body;
      emitTelemetry(normalized);

      const isStreamingMessages = localProtocol.messagesOperation(clientRequest.method, clientRequest.url) === 'messages' &&
        normalized.parsed?.stream === true;

      let stopHeartbeat = () => {};
      let settled = false;
      let forwardedStreamBytes = false;
      const streamBoundary = isStreamingMessages ? createSseFrameBoundary() : null;

      if (isStreamingMessages) {
        stopHeartbeat = startSseHeartbeat(
          clientResponse,
          'x-crouter-ollama-heartbeat',
          'crouter-ollama-heartbeat',
          config.heartbeatMs,
          streamBoundary.canWriteHeartbeat,
        );
        scope.signal.addEventListener('abort', stopHeartbeat, { once: true });
      }

      const failRelay = (message, status = 502, type, headers) => {
        stopHeartbeat();
        if (settled || scope.stopped()) return;
        settled = true;
        if (isStreamingMessages && !forwardedStreamBytes) {
          writeAnthropicError(clientResponse, { status, type, message, streaming: true, headers });
        } else if (!clientResponse.headersSent) {
          clientResponse.writeHead(status, { 'content-type': 'application/json' });
          clientResponse.end(JSON.stringify({ error: message }));
        } else if (!clientResponse.destroyed) {
          clientResponse.destroy();
        }
      };

      const upstreamHeaders = stripHopHeaders(clientRequest.headers, {
        host: `${config.upstreamHost}:${config.upstreamPort}`,
        'content-length': String(body.length),
      });
      const receive = (upstreamResponse) => {
        if (!scope.trackResponse(upstreamResponse)) { stopHeartbeat(); return; }
        const upstreamStatus = upstreamResponse.statusCode || 502;
        const failFormatted = (error, headers = upstreamResponse.headers) =>
          failRelay(error.message, error.status, error.type, headers);
        if (isStreamingMessages && upstreamStatus >= 400) {
          readUpstreamError(upstreamResponse, clientResponse, scope, 'Ollama', upstreamStatus, failFormatted);
          return;
        }
        const finish = () => {
          if (settled || scope.stopped()) return;
          settled = true;
          stopHeartbeat();
          clientResponse.end();
        };
        const interrupted = () => failRelay('Ollama upstream response interrupted');
        if (!isStreamingMessages) {
          clientResponse.writeHead(upstreamStatus, stripHopHeaders(upstreamResponse.headers));
          consumeUpstreamBody(upstreamResponse, clientResponse, scope, {
            onData(chunk) { clientResponse.write(chunk); },
            onEnd: finish,
            onInterrupted: interrupted,
          });
          return;
        }
        const reader = createSseBodyReader({
          label: 'Ollama', signal: scope.signal, emptyMessage: 'Ollama stream ended before any events',
          onSseChunk(chunk) {
            forwardedStreamBytes = true;
            // Raw passthrough: a transport chunk can end inside a UTF-8
            // codepoint, a field, or a CRLF; do not inject comments there.
            streamBoundary.observe(chunk);
            clientResponse.write(chunk);
          },
          onSseEnd: finish,
          onError(error) { failFormatted(error); upstreamResponse.destroy(); },
        });
        consumeUpstreamBody(upstreamResponse, clientResponse, scope, {
          onData: chunk => reader.push(chunk),
          onEnd: () => reader.finish(),
          onInterrupted() { reader.stop(); interrupted(); },
        });
      };
      try {
        const upstreamRequest = http.request({
          host: config.upstreamHost,
          port: config.upstreamPort,
          method: clientRequest.method,
          path: clientRequest.url,
          headers: upstreamHeaders,
          signal: scope.signal,
        }, receive);
        upstreamRequest.on('error', error => failRelay(error.message));
        scope.trackRequest(upstreamRequest);
        upstreamRequest.end(body);
      } catch (error) { failRelay(error.message); }
    }).catch((error) => {
      if (scope.stopped()) return;
      const tooLarge = error.code === 'ERR_BODY_TOO_LARGE';
      writeJsonError(clientResponse, tooLarge ? 413 : 400, {
        error: tooLarge ? 'Request body too large' : 'Invalid request body',
      });
    });
  });
}

const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === selfPath) {
  const config = resolveOllamaProxyConfig();
  const server = configureLongLivedServer(createOllamaHeartbeatServer(config), 'ollama heartbeat proxy server error');
  server.listen(config.listenPort, config.listenHost, () => {
    process.stdout.write(`ollama heartbeat proxy listening on http://${config.listenHost}:${config.listenPort}\n`);
  });
}
