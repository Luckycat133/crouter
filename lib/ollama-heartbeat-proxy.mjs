#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';
import ollamaCodec from './ollama-request-codec.js';

// Bound diagnostics when a streaming request receives ordinary JSON.
const MAX_NON_SSE_BYTES = 1024 * 1024;

const {
  configureLongLivedServer,
  createRequestScope,
  createSseFrameBoundary,
  formatEmbeddedUpstreamError,
  formatUpstreamError,
  readBoundedBody,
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

      const isStreamingMessages = clientRequest.method === 'POST' &&
        Boolean(clientRequest.url?.startsWith('/v1/messages')) &&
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
      const upstreamRequest = http.request({
        host: config.upstreamHost,
        port: config.upstreamPort,
        method: clientRequest.method,
        path: clientRequest.url,
        headers: upstreamHeaders,
        signal: scope.signal,
      }, (upstreamResponse) => {
        scope.upstreamResponses.add(upstreamResponse);
        upstreamResponse.once('close', () => scope.upstreamResponses.delete(upstreamResponse));
        if (scope.stopped()) {
          stopHeartbeat();
          upstreamResponse.destroy();
          return;
        }
        const upstreamStatus = upstreamResponse.statusCode || 502;
        if (isStreamingMessages && upstreamStatus >= 400) {
          const errorChunks = [];
          const emitError = () => {
            const formatted = formatUpstreamError('Ollama', upstreamStatus, Buffer.concat(errorChunks));
            failRelay(formatted.message, formatted.status, formatted.type, upstreamResponse.headers);
          };
          upstreamResponse.on('data', (chunk) => { if (!scope.stopped()) errorChunks.push(chunk); });
          upstreamResponse.once('end', emitError);
          upstreamResponse.once('aborted', emitError);
          upstreamResponse.once('close', () => { if (!upstreamResponse.complete) emitError(); });
          upstreamResponse.on('error', (error) => failRelay(error.message));
          return;
        }
        if (!isStreamingMessages) {
          clientResponse.writeHead(upstreamStatus, stripHopHeaders(upstreamResponse.headers));
        }
        const prefixDecoder = isStreamingMessages ? new StringDecoder('utf8') : null;
        let streamMode = null;
        const pending = [];
        let pendingBytes = 0;
        const forwardChunk = (chunk) => {
          forwardedStreamBytes = true;
          // A Node HTTP data chunk is not an SSE frame. Keep comments out of
          // partial fields, UTF-8 codepoints and split line terminators.
          if (streamBoundary) streamBoundary.observe(chunk);
          clientResponse.write(chunk);
        };
        upstreamResponse.on('data', (chunk) => {
          if (settled || scope.stopped()) return;
          if (!isStreamingMessages || streamMode === 'sse') {
            forwardChunk(chunk);
            return;
          }
          // The heartbeat has already committed HTTP 200/SSE. Inspect the
          // first non-whitespace character before forwarding any body bytes:
          // compatible servers may return a JSON error despite that status,
          // or mislabel valid SSE as JSON. Keep native event bytes untouched.
          pending.push(chunk);
          pendingBytes += chunk.length;
          if (streamMode === null) {
            const first = prefixDecoder.write(chunk).trimStart()[0];
            if (first === '{' || first === '[') streamMode = 'json';
            else if (first) {
              streamMode = 'sse';
              for (const part of pending) forwardChunk(part);
              pending.length = 0;
              pendingBytes = 0;
              return;
            }
          }
          if (pendingBytes > MAX_NON_SSE_BYTES) {
            pending.length = 0;
            failRelay('Invalid Ollama stream: oversized non-SSE response');
            upstreamResponse.destroy();
          }
        });
        upstreamResponse.once('end', () => {
          if (settled || scope.stopped()) return;
          if (isStreamingMessages && streamMode !== 'sse') {
            if (streamMode === 'json') {
              try {
                const packet = JSON.parse(Buffer.concat(pending, pendingBytes).toString('utf8').trim());
                const embedded = formatEmbeddedUpstreamError('Ollama', packet);
                if (embedded) failRelay(embedded.message, embedded.status, embedded.type, upstreamResponse.headers);
                else failRelay('Invalid Ollama stream: upstream returned JSON rather than SSE');
              } catch (_) {
                failRelay('Invalid Ollama stream: malformed JSON rather than SSE');
              }
            } else {
              failRelay('Ollama stream ended before any events');
            }
            return;
          }
          settled = true;
          stopHeartbeat();
          clientResponse.end();
        });
        const interrupted = () => failRelay('Ollama upstream response interrupted');
        upstreamResponse.once('aborted', interrupted);
        upstreamResponse.once('close', () => { if (!upstreamResponse.complete) interrupted(); });
        upstreamResponse.on('error', (error) => failRelay(error.message));
      });

      scope.upstreamRequests.add(upstreamRequest);
      upstreamRequest.once('close', () => scope.upstreamRequests.delete(upstreamRequest));
      upstreamRequest.on('error', (error) => failRelay(error.message));
      upstreamRequest.end(body);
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
