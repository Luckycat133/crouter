'use strict';

// Pure Anthropic Messages <-> OpenAI Chat Completions protocol translation,
// sampling/media budget normalization, and response helpers for local MLX adapters.

const {
  parseListenPort,
  parsePositiveNumber,
} = require('./proxy-common.js');
const {isIdentifier} = require('./local-message-protocol.js');
const {parseMaxImageRgbBytes,trimMessagesImageRgbBudget} = require('./anthropic-image-budget.js');
const {conversation, convertMessages, convertToolChoice, convertTools, validateRequest} = require('./anthropic-openai-request.js');
const {
  anthropicStream,
  anthropicUsage,
  toAnthropic,
} = require('./anthropic-openai-response.js');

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
  const maxImageRgbBytes = parseMaxImageRgbBytes(env.MLX_MAX_IMAGE_RGB_BYTES);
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
    maxImageRgbBytes,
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
  else if (Number.isSafeInteger(request.top_k) && request.top_k >= 0) converted.top_k = request.top_k;
  if (config.minP !== undefined) converted.min_p = config.minP;
  if (config.reasoningEffort !== undefined) {
    converted.reasoning_effort = config.reasoningEffort;
    converted.chat_template_kwargs.reasoning_effort = config.reasoningEffort;
  }
  converted.temperature = config.temperature !== undefined
    ? config.temperature
    : (Number.isFinite(request.temperature) && request.temperature >= 0 ? request.temperature : 0.7);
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
  if (!isIdentifier(requestedModel)) return false;
  if (config.allowAnyModel) return true;
  if (requestedModel === config.model) return true;
  return !config.inheritDefaults && Boolean(config.upstreamModel);
}

function toOpenAI(request, config = resolveMlxConfig()) {
  validateRequest(request);
  const rawMessages = conversation(request.messages, request.system);
  const messages = trimMessagesImageRgbBudget(rawMessages, config.maxImageRgbBytes);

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
  Object.assign(converted, convertTools(request));
  return converted;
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
};
