#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import proxyCommon from './proxy-common.js';

const {
  configureLongLivedServer,
  contentText,
  createSseDataParser,
  formatUpstreamError,
  parseListenPort,
  parsePositiveNumber,
  startSseHeartbeat,
  writeAnthropicError,
  writeSseEvent,
} = proxyCommon;

function getArg(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

function optionalFloat(raw) {
  return raw !== null && raw !== undefined ? parseFloat(raw) : undefined;
}

export function resolveMlxConfig(argv = process.argv, env = process.env) {
  const listenHost = env.MLX_PROXY_HOST || '127.0.0.1';
  const listenPort = parseListenPort('MLX_PROXY_PORT', getArg(argv, '--port') || env.MLX_PROXY_PORT || '11436');
  const upstreamHost = getArg(argv, '--upstream-host') || env.MLX_UPSTREAM_HOST || '10.211.55.2';
  const upstreamPort = parseListenPort('MLX_UPSTREAM_PORT', getArg(argv, '--upstream-port') || env.MLX_UPSTREAM_PORT || '18080');
  const model = getArg(argv, '--model') || env.MLX_MODEL || 'qwen3.8-27b';
  const upstreamModel = getArg(argv, '--upstream-model') || env.MLX_UPSTREAM_MODEL;
  const inheritDefaults = env.MLX_INHERIT_DEFAULTS === '1';
  const heartbeatMs = parsePositiveNumber('heartbeatMs', env.MLX_HEARTBEAT_INTERVAL_MS || 60000);
  const rawOutputOverride = env.MLX_MAX_OUTPUT_TOKENS;
  if (rawOutputOverride !== undefined && (!/^[1-9][0-9]*$/.test(rawOutputOverride) || !Number.isSafeInteger(Number(rawOutputOverride)))) {
    throw new Error('MLX_MAX_OUTPUT_TOKENS must be a positive integer');
  }
  return {
    listenHost,
    listenPort,
    upstreamHost,
    upstreamPort,
    model,
    upstreamModel,
    inheritDefaults,
    heartbeatMs,
    outputOverride: rawOutputOverride !== undefined ? Number(rawOutputOverride) : undefined,
    allowAnyModel: env.MLX_ALLOW_ANY_MODEL === '1' || env.MLX_ALLOW_ANY_MODEL === 'true',
    topK: env.MLX_TOP_K !== undefined ? Number(env.MLX_TOP_K) : undefined,
    minP: env.MLX_MIN_P !== undefined ? Number(env.MLX_MIN_P) : undefined,
    reasoningEffort: env.MLX_REASONING_EFFORT,
    temperature: optionalFloat(getArg(argv, '--temperature') ?? env.MLX_TEMPERATURE),
    topP: optionalFloat(getArg(argv, '--top-p') ?? env.MLX_TOP_P),
    repetitionPenalty: optionalFloat(getArg(argv, '--repetition-penalty') ?? env.MLX_REPETITION_PENALTY),
    presencePenalty: optionalFloat(getArg(argv, '--presence-penalty') ?? env.MLX_PRESENCE_PENALTY),
    frequencyPenalty: optionalFloat(getArg(argv, '--frequency-penalty') ?? env.MLX_FREQUENCY_PENALTY),
  };
}

function mediaReference(block) {
  const source = block?.source;
  if (typeof source === 'string') return source;
  if (!source || typeof source !== 'object') return '';
  if (source.type === 'url') return source.url || '';
  if (source.type === 'base64' && source.data) {
    const mediaType = source.media_type || (block.type === 'video' ? 'video/mp4' : 'image/png');
    return `data:${mediaType};base64,${source.data}`;
  }
  return source.url || '';
}

function openAIContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const converted = [];
  for (const block of content) {
    if (typeof block === 'string') {
      converted.push({ type: 'text', text: block });
    } else if (block?.type === 'text' && block.text) {
      converted.push({ type: 'text', text: block.text });
    } else if (block?.type === 'image') {
      const url = mediaReference(block);
      if (url) converted.push({ type: 'image_url', image_url: { url } });
    } else if (block?.type === 'video') {
      const url = mediaReference(block);
      if (url) converted.push({ type: 'video_url', video_url: { url } });
    }
  }
  return converted;
}

export function convertMessages(messages) {
  const converted = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || !['user', 'assistant'].includes(message.role)) continue;
    if (typeof message.content === 'string') {
      converted.push({ role: message.role, content: message.content });
      continue;
    }
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.role === 'assistant') {
      const text = blocks.filter((block) => block?.type === 'text').map((block) => block.text || '').join('');
      const reasoning = blocks.filter((block) => block?.type === 'thinking').map((block) => block.thinking || '').join('');
      const toolCalls = blocks.filter((block) => block?.type === 'tool_use').map((block, index) => ({
        id: block.id || `call_${index}`,
        type: 'function',
        function: {
          name: block.name || 'unknown_tool',
          arguments: JSON.stringify(block.input && typeof block.input === 'object' ? block.input : {}),
        },
      }));
      const output = { role: 'assistant', content: text || null };
      if (reasoning) output.reasoning_content = reasoning;
      if (toolCalls.length > 0) output.tool_calls = toolCalls;
      converted.push(output);
      continue;
    }

    const userContent = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result') {
        const toolContent = openAIContent(block.content);
        converted.push({
          role: 'tool',
          tool_call_id: block.tool_use_id || 'unknown_tool_call',
          content: contentText(block.content),
        });
        userContent.push(...toolContent.filter((item) => item.type !== 'text'));
      } else if (block.type === 'text') {
        if (block.text) userContent.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' || block.type === 'video') {
        userContent.push(...openAIContent([block]));
      }
    }
    if (userContent.length > 0) {
      const onlyText = userContent.every((item) => item.type === 'text');
      converted.push({
        role: 'user',
        content: onlyText ? userContent.map((item) => item.text).join('\n') : userContent,
      });
    }
  }
  return converted;
}

export function convertToolChoice(choice) {
  if (!choice || choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return 'auto';
}

function applyGenerationParams(converted, request, config) {
  if (config.inheritDefaults) {
    // Native generation_config owns defaults. Forward only explicit client
    // choices, including zero temperature, without inherited adapter overrides.
    if (Number.isInteger(request.max_tokens)) converted.max_tokens = request.max_tokens;
    for (const key of ['temperature', 'top_p', 'top_k']) {
      if (typeof request[key] === 'number') converted[key] = request[key];
    }
    if (['enabled', 'disabled', 'adaptive'].includes(request.thinking?.type)) {
      converted.chat_template_kwargs = { enable_thinking: request.thinking.type !== 'disabled' };
    }
    return;
  }

  converted.max_tokens = config.outputOverride !== undefined
    ? config.outputOverride
    : (Number.isInteger(request.max_tokens) ? request.max_tokens : 65536);
  converted.chat_template_kwargs = { enable_thinking: request.thinking?.type !== 'disabled' };

  if (config.topK !== undefined) converted.top_k = config.topK;
  if (config.minP !== undefined) converted.min_p = config.minP;
  if (config.reasoningEffort !== undefined) {
    converted.reasoning_effort = config.reasoningEffort;
    converted.chat_template_kwargs.reasoning_effort = config.reasoningEffort;
  }
  converted.temperature = config.temperature !== undefined
    ? config.temperature
    : (typeof request.temperature === 'number' && request.temperature > 0 ? request.temperature : 0.7);
  if (config.topP !== undefined) converted.top_p = config.topP;
  else if (typeof request.top_p === 'number') converted.top_p = request.top_p;

  for (const [sourceKey, targetKey] of [
    ['repetitionPenalty', 'repetition_penalty'],
    ['presencePenalty', 'presence_penalty'],
    ['frequencyPenalty', 'frequency_penalty'],
  ]) {
    if (config[sourceKey] !== undefined) converted[targetKey] = config[sourceKey];
  }
}

export function isAllowedModel(requestedModel, config) {
  const allowAny = Boolean(config.allowAnyModel);
  if (allowAny) return true;
  if (requestedModel === config.model) return true;
  return !config.inheritDefaults && Boolean(config.upstreamModel);
}

export function toOpenAI(request, config = resolveMlxConfig()) {
  const messages = [];
  const system = contentText(request.system);
  if (system) messages.push({ role: 'system', content: system });
  messages.push(...convertMessages(request.messages));

  const hasUserMessage = messages.some((m) => m.role === 'user' && (
    typeof m.content === 'string' ? m.content.trim().length > 0 : Array.isArray(m.content) ? m.content.length > 0 : true
  ));
  if (!hasUserMessage) {
    messages.push({ role: 'user', content: 'Please proceed with the task.' });
  }

  const targetModel = config.upstreamModel || ((config.allowAnyModel && request.model) ? request.model : config.model);
  const converted = {
    model: targetModel,
    messages,
    stream: request.stream === true,
  };
  if (converted.stream) converted.stream_options = { include_usage: true };
  applyGenerationParams(converted, request, config);

  if (Array.isArray(request.stop_sequences) && request.stop_sequences.length > 0) {
    converted.stop = request.stop_sequences;
  }
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    converted.tools = request.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || { type: 'object', properties: {} },
      },
    }));
    converted.tool_choice = convertToolChoice(request.tool_choice);
  }
  return converted;
}

function parseInput(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function stopReason(finishReason, hasTools) {
  if (hasTools || finishReason === 'tool_calls') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  return 'end_turn';
}

export function anthropicUsage(usage = {}) {
  const cached = usage.prompt_tokens_details?.cached_tokens || 0;
  return {
    input_tokens: Math.max(0, (usage.prompt_tokens || 0) - cached),
    output_tokens: usage.completion_tokens || 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

export function toAnthropic(response, modelName = 'qwen3.8-27b') {
  const choice = response.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  const reasoning = message.reasoning || message.reasoning_content;
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: 'local-mlx' });
  if (message.content) content.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls || []) {
    content.push({
      type: 'tool_use',
      id: call.id || `call_${content.length}`,
      name: call.function?.name || 'unknown_tool',
      input: parseInput(call.function?.arguments),
    });
  }
  return {
    id: response.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: modelName,
    content,
    stop_reason: stopReason(choice.finish_reason, (message.tool_calls || []).length > 0),
    stop_sequence: null,
    usage: anthropicUsage(response.usage),
  };
}

export function anthropicStream(response, id, modelName = 'qwen3.8-27b') {
  let blockIndex = -1;
  let openBlock = null;
  let finishReason = null;
  let usage = {};
  let done = false;
  const toolCalls = new Map();

  writeSseEvent(response, 'message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: modelName,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  const closeBlock = () => {
    if (openBlock === 'thinking') {
      writeSseEvent(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'signature_delta', signature: 'local-mlx' },
      });
    }
    if (openBlock !== null) {
      writeSseEvent(response, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
      openBlock = null;
    }
  };

  const ensureBlock = (type) => {
    if (openBlock === type) return;
    closeBlock();
    blockIndex += 1;
    openBlock = type;
    writeSseEvent(response, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: type === 'thinking'
        ? { type: 'thinking', thinking: '', signature: '' }
        : { type: 'text', text: '' },
    });
  };

  const consume = (packet) => {
    if (packet.usage) usage = packet.usage;
    const choice = packet.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    const reasoningDelta = delta.reasoning || delta.reasoning_content;
    if (reasoningDelta) {
      ensureBlock('thinking');
      writeSseEvent(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoningDelta },
      });
    }
    if (delta.content) {
      ensureBlock('text');
      writeSseEvent(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      });
    }
    for (const item of delta.tool_calls || []) {
      const key = Number.isInteger(item.index) ? item.index : toolCalls.size;
      const current = toolCalls.get(key) || { id: '', name: '', arguments: '' };
      if (item.id) current.id = item.id;
      if (item.function?.name) current.name += item.function.name;
      if (item.function?.arguments) current.arguments += item.function.arguments;
      toolCalls.set(key, current);
    }
  };

  const finish = () => {
    if (done) return;
    done = true;
    closeBlock();
    for (const [index, call] of [...toolCalls.entries()].sort(([a], [b]) => a - b)) {
      blockIndex += 1;
      writeSseEvent(response, 'content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'tool_use',
          id: call.id || `call_${index}`,
          name: call.name || 'unknown_tool',
          input: {},
        },
      });
      if (call.arguments) {
        writeSseEvent(response, 'content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: call.arguments },
        });
      }
      writeSseEvent(response, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    }
    writeSseEvent(response, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason(finishReason, toolCalls.size > 0), stop_sequence: null },
      usage: anthropicUsage(usage),
    });
    writeSseEvent(response, 'message_stop', { type: 'message_stop' });
    response.end();
  };
  return { consume, finish };
}

function sendUpstream(config, body, onResponse, onError) {
  const payload = Buffer.from(JSON.stringify(body));
  const request = http.request({
    host: config.upstreamHost,
    port: config.upstreamPort,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
  }, onResponse);
  request.on('error', onError);
  request.end(payload);
  return request;
}

export function createMlxAdapterServer(config) {
  function handleMessages(_clientRequest, clientResponse, request) {
    const streaming = request.stream === true;
    const effectiveConfig = {
      ...config,
      allowAnyModel: config.allowAnyModel || process.env.MLX_ALLOW_ANY_MODEL === '1' || process.env.MLX_ALLOW_ANY_MODEL === 'true',
    };
    const converted = toOpenAI(request, effectiveConfig);
    let stopHeartbeat = () => {};
    let upstreamRequest = null;
    let finished = false;

    const fail = (message, status = 502, type, headers) => {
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
    }

    upstreamRequest = sendUpstream(config, converted, (upstreamResponse) => {
      const upstreamStatus = upstreamResponse.statusCode || 500;
      if (upstreamStatus >= 400) {
        const chunks = [];
        upstreamResponse.on('data', (chunk) => chunks.push(chunk));
        upstreamResponse.on('end', () => {
          const formatted = formatUpstreamError('MLX', upstreamStatus, Buffer.concat(chunks));
          fail(formatted.message, formatted.status, formatted.type, upstreamResponse.headers);
        });
        upstreamResponse.on('error', (error) => fail(error.message));
        return;
      }
      if (!streaming) {
        const chunks = [];
        upstreamResponse.on('data', (chunk) => chunks.push(chunk));
        upstreamResponse.on('end', () => {
          try {
            clientResponse.writeHead(200, { 'content-type': 'application/json' });
            clientResponse.end(JSON.stringify(toAnthropic(JSON.parse(Buffer.concat(chunks).toString('utf8')), config.model)));
            finished = true;
          } catch (error) {
            fail(`Invalid MLX response: ${error.message}`);
          }
        });
        upstreamResponse.on('error', (error) => fail(error.message));
        return;
      }

      const output = anthropicStream(clientResponse, `msg_${Date.now()}`, config.model);
      const parser = createSseDataParser(
        (packet) => output.consume(packet),
        (error) => process.stderr.write(`invalid MLX stream packet: ${error.message}\n`),
      );
      upstreamResponse.setEncoding('utf8');
      upstreamResponse.on('data', (chunk) => parser.push(chunk));
      upstreamResponse.on('end', () => {
        parser.flush();
        finished = true;
        stopHeartbeat();
        output.finish();
      });
      upstreamResponse.on('error', (error) => fail(error.message));
    }, (error) => fail(error.message));

    clientResponse.on('close', () => {
      stopHeartbeat();
      if (!finished && upstreamRequest && !upstreamRequest.destroyed) upstreamRequest.destroy();
    });
  }

  return http.createServer((request, response) => {
    request.on('error', () => {});
    response.on('error', () => {});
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
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const effectiveConfig = {
          ...config,
          allowAnyModel: config.allowAnyModel || process.env.MLX_ALLOW_ANY_MODEL === '1' || process.env.MLX_ALLOW_ANY_MODEL === 'true',
        };
        if (!isAllowedModel(parsed.model, effectiveConfig)) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: `MLX adapter only accepts model ${config.model}` }));
          return;
        }
        handleMessages(request, response, parsed);
      } catch (error) {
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
    process.stdout.write(`MLX Anthropic adapter listening on http://${config.listenHost}:${config.listenPort}\n`);
  });
}
