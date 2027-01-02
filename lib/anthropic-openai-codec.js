'use strict';

// Pure Anthropic Messages <-> OpenAI Chat Completions protocol translation,
// sampling/media budget normalization, and response helpers for local MLX adapters.

const {
  parseListenPort,
  parsePositiveNumber,
} = require('./proxy-common.js');
const {isIdentifier} = require('./local-message-protocol.js');
const {parseMaxImageRgbBytes,trimMessagesImageRgbBudget} = require('./anthropic-image-budget.js');
const {resolveGenerationOptions,applyGenerationParams} = require('./anthropic-generation-options.js');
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

function resolveMlxConfig(argv = process.argv, env = process.env) {
  const listenHost = env.MLX_PROXY_HOST || '127.0.0.1';
  const listenPort = parseListenPort('MLX_PROXY_PORT', getArg(argv, '--port') || env.MLX_PROXY_PORT || '11436');
  const upstreamHost = getArg(argv, '--upstream-host') || env.MLX_UPSTREAM_HOST || '10.211.55.2';
  const upstreamPort = parseListenPort('MLX_UPSTREAM_PORT', getArg(argv, '--upstream-port') || env.MLX_UPSTREAM_PORT || '18080');
  const model = getArg(argv, '--model') || env.MLX_MODEL || 'qwen3.8-27b';
  const upstreamModel = getArg(argv, '--upstream-model') || env.MLX_UPSTREAM_MODEL;
  const inheritDefaults = env.MLX_INHERIT_DEFAULTS === '1';
  const allowAnyModel = env.MLX_ALLOW_ANY_MODEL === '1' || env.MLX_ALLOW_ANY_MODEL === 'true';
  const heartbeatMs = parsePositiveNumber('heartbeatMs', env.MLX_HEARTBEAT_INTERVAL_MS || 60000);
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
    maxImageRgbBytes,
    allowAnyModel,
    ...resolveGenerationOptions(argv,env,inheritDefaults,allowAnyModel&&!upstreamModel?undefined:model),
  };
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
