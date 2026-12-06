'use strict';

// Pure Anthropic Messages <-> OpenAI Chat Completions protocol translation,
// sampling parameter normalization, and SSE block state machine for local MLX adapters.

const {
  contentText,
  formatUpstreamError,
  parseListenPort,
  parsePositiveNumber,
  writeAnthropicError,
  writeSseEvent,
} = require('./proxy-common.js');

function getArg(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

function optionalFloat(raw) {
  return raw !== null && raw !== undefined ? parseFloat(raw) : undefined;
}

function resolveMlxConfig(argv = process.argv, env = process.env) {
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

function withRuntimeModelPolicy(config, env = process.env) {
  return {
    ...config,
    allowAnyModel: Boolean(config.allowAnyModel || env.MLX_ALLOW_ANY_MODEL === '1' || env.MLX_ALLOW_ANY_MODEL === 'true'),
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

function explicitReasoningEffort(request, config) {
  // The two native templates have different effort vocabularies. Resolve
  // only exact public model IDs, never a path or an arbitrary model prefix.
  const bonsai = config.model === 'ternary-bonsai-2.5-27b';
  const inkling = ['inkling-2-mini', 'inkling-2-mini:latest', 'inkling-2-mini-unbound-v3'].includes(config.model);
  if ((!bonsai && !inkling) || request.model !== config.model) return undefined;
  const outputConfig = request.output_config;
  if (!outputConfig || typeof outputConfig !== 'object' || !Object.hasOwn(outputConfig, 'effort')) return undefined;
  const effort = typeof outputConfig.effort === 'string' ? outputConfig.effort.trim().toLowerCase() : '';
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    throw new Error('output_config.effort must be low, medium, high, xhigh or max for this local model');
  }
  return bonsai && ['high', 'xhigh', 'max'].includes(effort) ? 'xhigh' : effort;
}

function isAllowedModel(requestedModel, config) {
  if (config.allowAnyModel) return true;
  if (requestedModel === config.model) return true;
  return !config.inheritDefaults && Boolean(config.upstreamModel);
}

function toOpenAI(request, config = resolveMlxConfig()) {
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
  // Explicit client control takes precedence over legacy adapter defaults.
  // An omitted effort remains omitted so native defaults keep ownership.
  const effort = explicitReasoningEffort(request, config);
  if (effort !== undefined) {
    converted.reasoning_effort = effort;
    converted.chat_template_kwargs = { ...converted.chat_template_kwargs, reasoning_effort: effort };
  }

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
  } catch (_) {
    return {};
  }
}

function stopReason(finishReason, hasTools) {
  if (hasTools || finishReason === 'tool_calls') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  return 'end_turn';
}

function anthropicUsage(usage = {}) {
  const cached = usage.prompt_tokens_details?.cached_tokens || 0;
  return {
    input_tokens: Math.max(0, (usage.prompt_tokens || 0) - cached),
    output_tokens: usage.completion_tokens || 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

function toAnthropic(response, modelName = 'qwen3.8-27b') {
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

function anthropicStream(response, id, modelName = 'qwen3.8-27b') {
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

  const fail = (message, status = 502, type) => {
    if (done) return;
    done = true;
    closeBlock();
    writeAnthropicError(response, { status, type, message, streaming: true });
  };

  const consume = (packet) => {
    if (done || !packet || typeof packet !== 'object') return;
    if (packet.error) {
      const code = Number(packet.error?.code || packet.error?.status) || 502;
      const formatted = formatUpstreamError('MLX', code >= 400 && code <= 599 ? code : 502, JSON.stringify(packet));
      fail(formatted.message, formatted.status, formatted.type);
      return;
    }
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
    if (!response.destroyed && !response.writableEnded) response.end();
  };

  return { consume, fail, finish, isDone: () => done };
}

module.exports = {
  anthropicStream,
  anthropicUsage,
  convertMessages,
  convertToolChoice,
  isAllowedModel,
  resolveMlxConfig,
  toAnthropic,
  toOpenAI,
  withRuntimeModelPolicy,
};
