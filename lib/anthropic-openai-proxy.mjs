#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import proxyCommon from './proxy-common.js';
import codec from './anthropic-openai-codec.js';
import localProtocol from './local-message-protocol.js';
import toolProtocol from './anthropic-openai-tools.js';
import registeredRuntime from './local-runtime-lease.js';
import legacyRuntime from './legacy-local-runtime.js';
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

function sendUpstream(config, body, signal, onResponse, onError, peer=null) {
  const payload = Buffer.from(JSON.stringify(body));
  const request = http.request({
    ...(peer?{createConnection:()=>peer}:{}),
    host: config.upstreamHost,
    port: config.upstreamPort,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length), ...(peer?{connection:'close'}:{}) },
    signal,
  }, onResponse);
  request.on('error', onError);
  request.end(payload);
  return request;
}

export function createMlxAdapterServer(config, registered=null, legacy=null, songe=null) {
  const binding=registered||legacy||songe;
  const boundLabel=songe?'Songe':legacy?'Legacy local':'Registered local';
  // The deployment config is a session snapshot. resolveMlxConfig reads
  // the allowed environment at construction, never during a later request.
  config = Object.freeze({...config});
  async function handleMessages(clientResponse, request, effectiveConfig, scope) {
    const streaming = request.stream === true;
    // Validate the original conversation even for a local loop-break reply.
    // The guard sees the original tool result identities and structure, not
    // the text/media-folded OpenAI projection. Only nudges need reconversion.
    const original = toOpenAI(request, effectiveConfig);
    const guard = applyToolLoopGuard(request);
    const converted = guard.action === 'nudge' ? toOpenAI(guard.payload, effectiveConfig) : original;
    // A pinned upstream model is a deployment alias for config.model. A
    // genuinely variable-model adapter must not label every answer as its
    // startup default when another model was actually selected.
    const responseModel = effectiveConfig.allowAnyModel && !effectiveConfig.upstreamModel
      ? request.model : effectiveConfig.model;
    if (guard.action === 'break') {
      if(binding&&!await binding.authorize(scope.signal)){
        if(!scope.stopped())writeAnthropicError(clientResponse,{status:503,message:boundLabel+' runtime is no longer verified; input was not sent.'});
        return;
      }
      if(scope.stopped())return;
      const message = {content: guard.message};
      if (streaming) {
        clientResponse.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
        const output = anthropicStream(clientResponse, `msg_${randomUUID()}`, responseModel);
        output.consume({choices: [{delta: message, finish_reason: 'stop'}]});
        output.finish();
      } else {
        clientResponse.writeHead(200, {'content-type': 'application/json'});
        clientResponse.end(JSON.stringify(toAnthropic({choices: [{message, finish_reason: 'stop'}]}, responseModel)));
      }
      return;
    }
    const toolPolicy = toolProtocol.responseToolPolicy(request);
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

    // The registered adapter is shared by exact model leases. Authenticate
    // this actual native socket, not a prior status response or the fixed
    // upstream address. A failed check never attaches an HTTP writer.
    let peer=null;
    if(binding){
      peer=await binding.preparePeer(scope.signal);
      if(scope.stopped()){peer?.destroy();return;}
      if(!peer){fail(boundLabel+' native endpoint is no longer verified; input was not sent.',503);return;}
      scope.signal.addEventListener('abort',()=>peer.destroy(),{once:true});
    }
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
      if (upstreamStatus < 200 || upstreamStatus >= 300) {
        // Do not follow redirects, or treat a completion-shaped non-success
        // response as a successful generation.
        fail(`MLX returned unexpected HTTP ${upstreamStatus}`);
        upstreamResponse.destroy();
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
            let packet;
            try { packet = JSON.parse(rawText); }
            catch (_) { fail('Invalid MLX response: malformed JSON'); return; }
            try {
              const embeddedError = formatEmbeddedUpstreamError('MLX', packet);
              if (embeddedError) { failFormatted(embeddedError); return; }
              const anthropicPayload = toAnthropic(packet, responseModel, {toolPolicy});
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
        output = anthropicStream(clientResponse, `msg_${randomUUID()}`, responseModel, {
          toolPolicy,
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
      const upstreamRequest = sendUpstream(config, converted, scope.signal, receive, error => fail(error.message),peer);
      scope.trackRequest(upstreamRequest);
    } catch (error) { peer?.destroy();fail(error.message); }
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
        ...(registered?{registered_native_binding:1}:{}),
        ...(legacy?{legacy_native_binding:legacy.health}:{}),
        ...(songe?{songe_service_binding:songe.health}:{}),
      }));
      return;
    }
    const operation = localProtocol.messagesOperation(request.method, request.url);
    if (operation !== 'messages') {
      request.resume();
      // OpenAI Chat Completions is not a tokenizer. Never generate text or
      // manufacture a count when the native backend cannot count tokens.
      if (operation === 'count_tokens') {
        writeAnthropicError(response, {status:404, message:'Token counting is not supported by this local OpenAI adapter'});
      } else {
        writeJsonError(response, 404, {error:'Not Found'});
      }
      return;
    }
    const scope = createRequestScope(request, response);
    readBoundedBody(request, {isStopped: scope.stopped}).then(body => {
      if (scope.stopped() || body === null) return;
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')); }
      catch (_) { throw new Error('Request body is not valid JSON'); }
      if (!localProtocol.isObject(parsed) || !isAllowedModel(parsed.model, config)) {
        writeJsonError(response, 400, {error: `MLX adapter only accepts model ${config.model}`});
        return;
      }
      return handleMessages(response, parsed, config, scope);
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
  const registered=process.argv.includes('--registered-runtime')?registeredRuntime.bindRegisteredAdapter(process.env.CROUTER_REGISTERED_LOCAL_RUNTIME??'',config):null;
  const legacy=process.argv.includes('--legacy-runtime')?legacyRuntime.bindLegacyAdapter(process.env.CROUTER_LEGACY_NATIVE_BINDING??'',config):null;
  if(registered&&legacy)throw Error('Conflicting local runtime bindings');
  const server = configureLongLivedServer(createMlxAdapterServer(config,registered,legacy), 'MLX adapter error');
  server.listen(config.listenPort, config.listenHost, () => {
    process.stdout.write(`MLX Anthropic adapter listening on http://${config.listenHost}:${server.address().port}\n`);
  });
}
