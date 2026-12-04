#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';

const {
  configureLongLivedServer,
  contentText,
  formatUpstreamError,
  parsePositiveNumber,
  startSseHeartbeat,
  stripHopHeaders,
  writeAnthropicError,
} = proxyCommon;

export const effortRewriteVersion = 'deepseek-anthropic-pass-through-v2';
export const imageFallbackVersion = 'deepseek-text-image-v1';
export const effortClampVersion = 'ollama-effort-clamp-v1';
export const dflashEffortVersion = 'qwen38-dflash-named-effort-v2';

const dflashModels = new Set(['qwen3.8:27b-dflash', 'dflash/qwen3.8-27b']);
const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max'];
const imageFallbackText = '[Image omitted by crouter: this local DeepSeek model is text-only. Continue without native vision; use browser DOM, console output, Canvas pixel statistics, or other text-based inspection instead.]';

export function resolveOllamaProxyConfig(env = process.env) {
  const listenHost = env.OLLAMA_HEARTBEAT_HOST || '127.0.0.1';
  const listenPort = parsePositiveNumber('listenPort', env.OLLAMA_HEARTBEAT_PORT || 11435);
  const upstreamHost = env.OLLAMA_UPSTREAM_HOST || '127.0.0.1';
  const upstreamPort = parsePositiveNumber('upstreamPort', env.OLLAMA_UPSTREAM_PORT || 11434);
  const heartbeatMs = parsePositiveNumber('heartbeatMs', env.OLLAMA_HEARTBEAT_INTERVAL_MS || 60000);
  // Highest reasoning effort the selected local model accepts. Empty means "leave
  // whatever Claude Code sends untouched", which is the right default for models
  // whose chat template does accept every level.
  const effortCap = (env.OLLAMA_EFFORT_MAX || '').trim().toLowerCase();
  if (effortCap && !effortOrder.includes(effortCap)) {
    throw new Error(`OLLAMA_EFFORT_MAX must be one of ${effortOrder.join('|')}`);
  }
  // Opt in only after the selected model's template has been verified to accept
  // system turns in their original positions. Moving a new system turn to the
  // front changes the prefix and invalidates an otherwise reusable KV cache.
  const systemOrderModels = (env.OLLAMA_SYSTEM_ORDER_MODELS || '').trim();
  const preserveSystemModels = new Set(systemOrderModels.split(/\s+/).filter(Boolean));
  return {
    listenHost,
    listenPort,
    upstreamHost,
    upstreamPort,
    heartbeatMs,
    effortCap,
    systemOrderModels,
    preserveSystemModels,
  };
}

export function downgradeImageBlocks(content, counter, allowToolResults = true) {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (!block || typeof block !== 'object') return block;
    if (block.type === 'image') {
      counter.count += 1;
      return {
        type: 'text',
        text: imageFallbackText,
        ...(block.cache_control ? { cache_control: block.cache_control } : {}),
      };
    }
    if (allowToolResults && block.type === 'tool_result' && Array.isArray(block.content)) {
      return { ...block, content: downgradeImageBlocks(block.content, counter, false) };
    }
    return block;
  });
}

// Retain the compatibility cap for older local profiles whose Ollama/template
// combination rejects higher efforts. Model-defined named levels on the exact
// DFlash2 profile are handled separately, without changing those older routes.
export function clampLocalEffort(parsed, cap) {
  if (!cap) return null;
  const requested = typeof parsed.output_config?.effort === 'string'
    ? parsed.output_config.effort.trim().toLowerCase()
    : '';
  if (!requested || requested === cap) return null;
  const requestedRank = effortOrder.indexOf(requested);
  if (requestedRank > -1 && requestedRank <= effortOrder.indexOf(cap)) return null;
  parsed.output_config = { ...parsed.output_config, effort: cap };
  return { requested_effort: requested, effective_effort: cap, cap };
}

export function normalizeDFlashEffort(parsed) {
  const requested = typeof parsed.output_config?.effort === 'string'
    ? parsed.output_config.effort.trim().toLowerCase()
    : '';
  // An explicit off switch remains authoritative. Otherwise Qwen's supported
  // levels are low, medium and xhigh; Claude's high/max select its highest.
  if (parsed.thinking?.type === 'disabled') {
    return {
      version: dflashEffortVersion,
      model: parsed.model,
      requested_effort: requested || null,
      effective_effort: 'disabled',
      rewritten: false,
    };
  }
  const effective = ['low', 'medium', 'xhigh'].includes(requested) ? requested : 'xhigh';
  let rewritten = parsed.output_config?.effort !== effective;
  if (rewritten) parsed.output_config = { ...parsed.output_config, effort: effective };
  // In Ollama 0.40.6 enabled sets a boolean before output_config is inspected,
  // so a lower named effort would be silently ignored. Adaptive leaves the
  // named effort in control. budget_tokens is not enforced by Ollama and is
  // not valid on Anthropic's adaptive request shape.
  if (parsed.thinking?.type === 'enabled') {
    const { budget_tokens: _budget, ...thinking } = parsed.thinking;
    parsed.thinking = { ...thinking, type: 'adaptive' };
    rewritten = true;
  }
  return {
    version: dflashEffortVersion,
    model: parsed.model,
    requested_effort: requested || null,
    effective_effort: effective,
    rewritten,
  };
}

// Qwen's Jinja chat template raises as soon as a system turn follows any other
// turn, and Ollama emits the top-level `system` field ahead of `messages`. Fold
// late system turns into the top-level field unless explicitly preserved.
export function foldSystemMessages(parsed, preserveSystemModels = new Set()) {
  const model = typeof parsed.model === 'string' ? parsed.model : '';
  if (preserveSystemModels.has(model) || !Array.isArray(parsed.messages)) return 0;
  const systemMsgs = parsed.messages.filter((m) => m?.role === 'system');
  if (systemMsgs.length === 0) return 0;
  const systemText = systemMsgs.map((m) => contentText(m.content)).filter(Boolean).join('\n\n');
  const declaredSystem = Array.isArray(parsed.system)
    ? parsed.system
    : (typeof parsed.system === 'string' && parsed.system ? [{ type: 'text', text: parsed.system }] : []);
  parsed.system = systemText
    ? [...declaredSystem, { type: 'text', text: systemText }]
    : declaredSystem;
  parsed.messages = parsed.messages.filter((m) => m?.role !== 'system');
  return systemMsgs.length;
}

export function normalizeOllamaRequest(body, method, url, { effortCap = '', preserveSystemModels = new Set() } = {}) {
  if (method !== 'POST' || !url?.startsWith('/v1/messages')) {
    return {
      body,
      parsed: null,
      systemFoldTelemetry: null,
      effortTelemetry: null,
      imageTelemetry: null,
      effortClampTelemetry: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return {
      body,
      parsed: null,
      systemFoldTelemetry: null,
      effortTelemetry: null,
      imageTelemetry: null,
      effortClampTelemetry: null,
    };
  }

  const model = typeof parsed.model === 'string' ? parsed.model : '';
  if (!/^deepseek-v4(?:-|:)/i.test(model)) {
    const foldedCount = foldSystemMessages(parsed, preserveSystemModels);
    const systemFoldTelemetry = foldedCount > 0
      ? { model, system_msgs_folded: foldedCount }
      : null;
    const isDFlash = dflashModels.has(model);
    const dflashEffort = isDFlash ? normalizeDFlashEffort(parsed) : null;
    const clamped = isDFlash ? null : clampLocalEffort(parsed, effortCap);
    const modified = foldedCount > 0 || Boolean(clamped) || Boolean(dflashEffort?.rewritten);
    return {
      body: modified ? Buffer.from(JSON.stringify(parsed)) : body,
      parsed,
      systemFoldTelemetry,
      effortTelemetry: dflashEffort,
      imageTelemetry: null,
      effortClampTelemetry: clamped,
    };
  }

  const requested = typeof parsed.output_config?.effort === 'string'
    ? parsed.output_config.effort.trim().toLowerCase()
    : '';
  // Keep Claude Code's Anthropic thinking request intact. Telemetry is
  // observational only; it must not overstate effective local capability.
  const effortTelemetry = requested
    ? {
        model,
        requested_effort: requested,
        effective_effort: parsed.thinking?.type === 'disabled' ? 'disabled' : 'ollama_think_enabled',
        rewritten: false,
      }
    : null;

  // Replace nested Anthropic image blocks for text-only DeepSeek V4; multimodal
  // Ollama models remain untouched.
  const imageCounter = { count: 0 };
  if (Array.isArray(parsed.messages)) {
    parsed.messages = parsed.messages.map((message) => {
      if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
      return { ...message, content: downgradeImageBlocks(message.content, imageCounter) };
    });
  }
  const imageTelemetry = imageCounter.count > 0
    ? { model, images_downgraded: imageCounter.count }
    : null;

  const normalizedBody = Buffer.from(JSON.stringify(parsed));
  return {
    body: body.equals(normalizedBody) ? body : normalizedBody,
    parsed,
    systemFoldTelemetry: null,
    effortTelemetry,
    imageTelemetry,
    effortClampTelemetry: null,
  };
}

export function createOllamaHeartbeatServer(config) {
  return http.createServer((clientRequest, clientResponse) => {
    clientResponse.on('error', () => {});
    clientRequest.on('error', () => {});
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

    const chunks = [];
    clientRequest.on('data', (chunk) => chunks.push(chunk));
    clientRequest.on('end', () => {
      const incomingBody = Buffer.concat(chunks);
      const normalized = normalizeOllamaRequest(incomingBody, clientRequest.method, clientRequest.url, config);
      const body = normalized.body;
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

      const isStreamingMessages = clientRequest.method === 'POST' &&
        Boolean(clientRequest.url?.startsWith('/v1/messages')) &&
        normalized.parsed?.stream === true;

      let stopHeartbeat = () => {};
      let upstreamRequest = null;
      let finished = false;

      if (isStreamingMessages) {
        stopHeartbeat = startSseHeartbeat(
          clientResponse,
          'x-crouter-ollama-heartbeat',
          'crouter-ollama-heartbeat',
          config.heartbeatMs,
        );
      }

      const upstreamHeaders = stripHopHeaders(clientRequest.headers, {
        host: `${config.upstreamHost}:${config.upstreamPort}`,
        'content-length': String(body.length),
      });
      upstreamRequest = http.request({
        host: config.upstreamHost,
        port: config.upstreamPort,
        method: clientRequest.method,
        path: clientRequest.url,
        headers: upstreamHeaders,
      }, (upstreamResponse) => {
        const upstreamStatus = upstreamResponse.statusCode || 502;
        if (isStreamingMessages && upstreamStatus >= 400) {
          const errorChunks = [];
          upstreamResponse.on('data', (chunk) => errorChunks.push(chunk));
          upstreamResponse.on('end', () => {
            finished = true;
            stopHeartbeat();
            const formatted = formatUpstreamError('Ollama', upstreamStatus, Buffer.concat(errorChunks));
            writeAnthropicError(clientResponse, {
              status: formatted.status,
              type: formatted.type,
              message: formatted.message,
              streaming: true,
            });
          });
          upstreamResponse.on('error', (error) => {
            stopHeartbeat();
            if (!clientResponse.destroyed) clientResponse.destroy(error);
          });
          return;
        }
        if (!isStreamingMessages) {
          clientResponse.writeHead(upstreamStatus, stripHopHeaders(upstreamResponse.headers));
        }
        upstreamResponse.on('data', (chunk) => clientResponse.write(chunk));
        upstreamResponse.on('end', () => {
          finished = true;
          stopHeartbeat();
          clientResponse.end();
        });
        upstreamResponse.on('error', (error) => {
          stopHeartbeat();
          if (!clientResponse.destroyed) clientResponse.destroy(error);
        });
      });

      upstreamRequest.on('error', (error) => {
        stopHeartbeat();
        if (isStreamingMessages) {
          writeAnthropicError(clientResponse, { status: 502, message: error.message, streaming: true });
        } else if (!clientResponse.headersSent) {
          clientResponse.writeHead(502, { 'content-type': 'application/json' });
          clientResponse.end(JSON.stringify({ error: error.message }));
        } else {
          clientResponse.destroy(error);
        }
      });
      upstreamRequest.end(body);

      clientResponse.on('close', () => {
        stopHeartbeat();
        if (!finished && upstreamRequest && !upstreamRequest.destroyed) upstreamRequest.destroy();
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
