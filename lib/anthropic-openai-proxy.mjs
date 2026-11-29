#!/usr/bin/env node

import http from 'node:http';

const listenHost = process.env.MLX_PROXY_HOST || '127.0.0.1';
const songe = process.env.OLLAMA_SONGE_ADAPTER === '1';
function port(name, value) {
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return parsed;
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const listenPortValue = getArg('--port') || process.env.MLX_PROXY_PORT || '11436';
const listenPort = songe && listenPortValue === '0' ? 0 : port('MLX_PROXY_PORT', listenPortValue);
const upstreamHost = getArg('--upstream-host') || process.env.MLX_UPSTREAM_HOST || '10.211.55.2';
const upstreamPort = port('MLX_UPSTREAM_PORT', getArg('--upstream-port') || process.env.MLX_UPSTREAM_PORT || '18080');
const model = getArg('--model') || process.env.MLX_MODEL || 'qwen3.8-27b';
const upstreamModel = getArg('--upstream-model') || process.env.MLX_UPSTREAM_MODEL;
const inheritDefaults = process.env.MLX_INHERIT_DEFAULTS === '1';
const heartbeatMs = Number(process.env.MLX_HEARTBEAT_INTERVAL_MS || 60000);
const outputOverride = process.env.MLX_MAX_OUTPUT_TOKENS;
const songeHauhauModel = songe ? process.env.OLLAMA_SONGE_HAUHAU_MODEL : null;
const songeHuihuiModel = songe && !songeHauhauModel ? process.env.OLLAMA_SONGE_HUIHUI_MODEL : null;
const songeMLXModel = songeHauhauModel || songeHuihuiModel;
const huihuiPricingModel = 'abliterated-dflash/qwen3.8-27b';
const songeModels = new Map(songeHauhauModel ? [
  ['qwen3.6-hauhau:35b-a3b-mlx', songeHauhauModel],
] : [
  ['qwen3.8-abliterated:27b-dflash', songeHuihuiModel || 'songe/qwen3.8-abliterated-27b-dflash'],
  [huihuiPricingModel, songeHuihuiModel || 'songe/qwen3.8-abliterated-27b-dflash'],
  [`${huihuiPricingModel}:latest`, songeHuihuiModel || 'songe/qwen3.8-abliterated-27b-dflash'],
]);
if (!songeMLXModel) {
  for (const id of ['qwen3.8:27b-dflash', 'dflash/qwen3.8-27b', 'dflash/qwen3.8-27b:latest']) {
    songeModels.set(id, 'songe/qwen3.8-27b-dflash');
  }
}
const upstreamName = songe ? 'Songe' : 'MLX';
if (outputOverride !== undefined && (!/^[1-9][0-9]*$/.test(outputOverride) || !Number.isSafeInteger(Number(outputOverride)))) {
  throw new Error('MLX_MAX_OUTPUT_TOKENS must be a positive integer');
}

if (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0) throw new Error('heartbeatMs must be a positive number');

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (typeof block === 'string') return block;
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'text') return block.text || '';
    return '';
  }).filter(Boolean).join('\n');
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

function convertMessages(messages) {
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

function convertToolChoice(choice) {
  if (!choice || choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return 'auto';
}

function explicitReasoningEffort(request) {
  // The two native templates have different effort vocabularies. Resolve
  // only exact public model IDs, never a path or an arbitrary model prefix.
  const bonsai = model === 'ternary-bonsai-2.5-27b';
  const inkling = ['inkling-2-mini', 'inkling-2-mini:latest', 'inkling-2-mini-unbound-v3'].includes(model);
  if ((!bonsai && !inkling) || request.model !== model) return undefined;
  const config = request.output_config;
  if (!config || typeof config !== 'object' || !Object.hasOwn(config, 'effort')) return undefined;
  const effort = typeof config.effort === 'string' ? config.effort.trim().toLowerCase() : '';
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    throw new Error('output_config.effort must be low, medium, high, xhigh or max for this local model');
  }
  return bonsai && ['high', 'xhigh', 'max'].includes(effort) ? 'xhigh' : effort;
}

function toOpenAI(request) {
  const messages = [];
  const system = contentText(request.system);
  if (system) messages.push({ role: 'system', content: system });
  messages.push(...convertMessages(request.messages));

  const hasUserMessage = messages.some(m => m.role === 'user' && (typeof m.content === 'string' ? m.content.trim().length > 0 : Array.isArray(m.content) ? m.content.length > 0 : true));
  if (!hasUserMessage) {
    messages.push({ role: 'user', content: 'Please proceed with the task.' });
  }

  const allowAny = process.env.MLX_ALLOW_ANY_MODEL === '1' || process.env.MLX_ALLOW_ANY_MODEL === 'true';
  const targetModel = songeModels.get(request.model);
  const converted = {
    model: songe ? targetModel : upstreamModel || ((allowAny && request.model) ? request.model : model),
    messages,
    stream: request.stream === true,
    max_tokens: outputOverride !== undefined ? Number(outputOverride)
      : (Number.isInteger(request.max_tokens) ? request.max_tokens : 65536),
    chat_template_kwargs: { enable_thinking: request.thinking?.type !== 'disabled' },
  };
  if (converted.stream) converted.stream_options = { include_usage: true };
  if (inheritDefaults) {
    // Native generation_config owns defaults. Forward only explicit client
    // choices, including zero temperature, without inherited adapter overrides.
    delete converted.max_tokens;
    delete converted.chat_template_kwargs;
    if (Number.isInteger(request.max_tokens)) converted.max_tokens = request.max_tokens;
    for (const key of ['temperature', 'top_p', 'top_k']) {
      if (typeof request[key] === 'number') converted[key] = request[key];
    }
    if (['enabled', 'disabled', 'adaptive'].includes(request.thinking?.type)) {
      converted.chat_template_kwargs = { enable_thinking: request.thinking.type !== 'disabled' };
    }
  } else {
    if (process.env.MLX_TOP_K !== undefined) converted.top_k = Number(process.env.MLX_TOP_K);
    if (process.env.MLX_MIN_P !== undefined) converted.min_p = Number(process.env.MLX_MIN_P);
    if (process.env.MLX_REASONING_EFFORT !== undefined) {
      converted.reasoning_effort = process.env.MLX_REASONING_EFFORT;
      converted.chat_template_kwargs.reasoning_effort = process.env.MLX_REASONING_EFFORT;
    }
    const envTemp = getArg('--temperature') || process.env.MLX_TEMPERATURE;
    converted.temperature = envTemp !== null && envTemp !== undefined
      ? parseFloat(envTemp)
      : (typeof request.temperature === 'number' && request.temperature > 0 ? request.temperature : 0.7);

    const envTopP = getArg('--top-p') || process.env.MLX_TOP_P;
    if (envTopP !== null && envTopP !== undefined) {
      converted.top_p = parseFloat(envTopP);
    } else if (typeof request.top_p === 'number') {
      converted.top_p = request.top_p;
    }

    const envRep = getArg('--repetition-penalty') || process.env.MLX_REPETITION_PENALTY;
    if (envRep !== null && envRep !== undefined) {
      converted.repetition_penalty = parseFloat(envRep);
    }

    const envPres = getArg('--presence-penalty') || process.env.MLX_PRESENCE_PENALTY;
    if (envPres !== null && envPres !== undefined) {
      converted.presence_penalty = parseFloat(envPres);
    }

    const envFreq = getArg('--frequency-penalty') || process.env.MLX_FREQUENCY_PENALTY;
    if (envFreq !== null && envFreq !== undefined) {
      converted.frequency_penalty = parseFloat(envFreq);
    }
  }
  // Explicit client control takes precedence over legacy adapter defaults.
  // An omitted effort remains omitted so native defaults keep ownership.
  const effort = explicitReasoningEffort(request);
  if (effort !== undefined) {
    converted.reasoning_effort = effort;
    converted.chat_template_kwargs = { ...converted.chat_template_kwargs, reasoning_effort: effort };
  }
  if (songe) {
    delete converted.chat_template_kwargs;
    if (songeMLXModel) {
      // Native MLX-LM consumes the chat-template toggle, rather than Ollama's
      // named reasoning effort field.
      delete converted.reasoning_effort;
      if (['enabled', 'disabled', 'adaptive'].includes(request.thinking?.type)) {
        converted.chat_template_kwargs = { enable_thinking: request.thinking.type !== 'disabled' };
      }
    } else {
      const requested = request.output_config?.effort;
      converted.reasoning_effort = request.thinking?.type === 'disabled' ? 'none'
        : targetModel === 'songe/qwen3.8-27b-dflash'
          ? (['low', 'medium', 'xhigh'].includes(requested) ? requested : 'xhigh')
          : requested === 'low' ? 'low' : 'medium';
    }
    if (request.output_config?.format?.type === 'json_schema') {
      converted.response_format = {
        type: 'json_schema',
        json_schema: { name: 'response', schema: request.output_config.format.schema },
      };
    }
  }
  if (Array.isArray(request.stop_sequences) && request.stop_sequences.length > 0) converted.stop = request.stop_sequences;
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

function toAnthropic(response, responseModel) {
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
  const usage = response.usage || {};
  const cached = usage.prompt_tokens_details?.cached_tokens || 0;
  return {
    id: response.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: responseModel,
    content,
    stop_reason: stopReason(choice.finish_reason, (message.tool_calls || []).length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (usage.prompt_tokens || 0) - cached),
      output_tokens: usage.completion_tokens || 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  };
}

function event(response, name, data) {
  if (!response.destroyed) response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function anthropicStream(response, id, responseModel) {
  let blockIndex = -1;
  let openBlock = null;
  let finishReason = null;
  let usage = {};
  let done = false;
  const toolCalls = new Map();

  event(response, 'message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: responseModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  const closeBlock = () => {
    if (openBlock === 'thinking') {
      event(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'signature_delta', signature: 'local-mlx' },
      });
    }
    if (openBlock !== null) {
      event(response, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
      openBlock = null;
    }
  };

  const ensureBlock = (type) => {
    if (openBlock === type) return;
    closeBlock();
    blockIndex += 1;
    openBlock = type;
    event(response, 'content_block_start', {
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
      event(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoningDelta },
      });
    }
    if (delta.content) {
      ensureBlock('text');
      event(response, 'content_block_delta', {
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
      event(response, 'content_block_start', {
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
        event(response, 'content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: call.arguments },
        });
      }
      event(response, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    }
    const cached = usage.prompt_tokens_details?.cached_tokens || 0;
    event(response, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason(finishReason, toolCalls.size > 0), stop_sequence: null },
      usage: {
        input_tokens: Math.max(0, (usage.prompt_tokens || 0) - cached),
        output_tokens: usage.completion_tokens || 0,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
    });
    event(response, 'message_stop', { type: 'message_stop' });
    response.end();
  };
  return { consume, finish };
}

function sendUpstream(body, onResponse, onError) {
  const payload = Buffer.from(JSON.stringify(body));
  const request = http.request({
    host: upstreamHost,
    port: upstreamPort,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
  }, onResponse);
  request.on('error', onError);
  request.end(payload);
  return request;
}

function handleMessages(clientRequest, clientResponse, request) {
  const streaming = request.stream === true;
  const converted = toOpenAI(request);
  const responseModel = songeHuihuiModel ? huihuiPricingModel : songe ? request.model : model;
  let heartbeat = null;
  let upstreamRequest = null;
  let finished = false;
  const stopHeartbeat = () => {
    if (heartbeat !== null) clearInterval(heartbeat);
    heartbeat = null;
  };
  const fail = (message, status = 502) => {
    stopHeartbeat();
    if (streaming && clientResponse.headersSent) {
      event(clientResponse, 'error', { type: 'error', error: { type: 'api_error', message } });
      clientResponse.end();
    } else if (!clientResponse.headersSent) {
      clientResponse.writeHead(status, { 'content-type': 'application/json' });
      clientResponse.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
    }
  };

  if (streaming) {
    clientResponse.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-crouter-mlx-heartbeat': '1',
    });
    clientResponse.flushHeaders();
    clientResponse.write(': crouter-mlx-heartbeat\n\n');
    heartbeat = setInterval(() => {
      if (!clientResponse.destroyed) clientResponse.write(': crouter-mlx-heartbeat\n\n');
    }, heartbeatMs);
    heartbeat.unref();
  }

  upstreamRequest = sendUpstream(converted, (upstreamResponse) => {
    if ((upstreamResponse.statusCode || 500) >= 400) {
      const chunks = [];
      upstreamResponse.on('data', (chunk) => chunks.push(chunk));
      upstreamResponse.on('end', () => fail(`${upstreamName} returned HTTP ${upstreamResponse.statusCode}: ${Buffer.concat(chunks).toString('utf8')}`));
      return;
    }
    if (!streaming) {
      const chunks = [];
      upstreamResponse.on('data', (chunk) => chunks.push(chunk));
      upstreamResponse.on('end', () => {
        try {
          clientResponse.writeHead(200, { 'content-type': 'application/json' });
          clientResponse.end(JSON.stringify(toAnthropic(JSON.parse(Buffer.concat(chunks).toString('utf8')), responseModel)));
          finished = true;
        } catch (error) {
          fail(`Invalid ${upstreamName} response: ${error.message}`);
        }
      });
      return;
    }

    const output = anthropicStream(clientResponse, `msg_${Date.now()}`, responseModel);
    let buffer = '';
    upstreamResponse.setEncoding('utf8');
    upstreamResponse.on('data', (chunk) => {
      buffer += chunk.replace(/\r\n/g, '\n');
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary < 0) break;
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try { output.consume(JSON.parse(data)); }
          catch (error) { process.stderr.write(`invalid MLX stream packet: ${error.message}\n`); }
        }
      }
    });
    upstreamResponse.on('end', () => {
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

const server = http.createServer((request, response) => {
  request.on('error', () => {});
  response.on('error', () => {});
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      ok: true,
      service: songe ? 'crouter-ollama-songe-adapter' : 'crouter-mlx-anthropic-adapter',
      upstream: `${upstreamHost}:${upstreamPort}`,
      model,
      upstream_model: songeMLXModel || upstreamModel || model,
      inherit_defaults: inheritDefaults,
      heartbeat_ms: heartbeatMs,
    }));
    return;
  }
  if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages') ||
      (songe && request.url.split('?')[0] !== '/v1/messages')) {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const allowAny = process.env.MLX_ALLOW_ANY_MODEL === '1' || process.env.MLX_ALLOW_ANY_MODEL === 'true';
      if (songe && !songeModels.has(parsed.model)) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Songe adapter does not accept this model ID' }));
        return;
      }
      if (!songe && !allowAny && parsed.model !== model && (inheritDefaults || !upstreamModel)) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: `MLX adapter only accepts model ${model}` }));
        return;
      }
      handleMessages(request, response, parsed);
    } catch (error) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: `Invalid request: ${error.message}` }));
    }
  });
});

server.on('clientError', (_error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  else socket.destroy();
});
server.on('error', (error) => {
  process.stderr.write(`MLX adapter error: ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
// Disable Node's default 300s requestTimeout / 60s headersTimeout for long local MLX runs.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.listen(listenPort, listenHost, () => {
  process.stdout.write(`${upstreamName} Anthropic adapter listening on http://${listenHost}:${server.address().port}\n`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
