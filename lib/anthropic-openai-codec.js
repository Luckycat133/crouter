'use strict';

// Pure Anthropic Messages <-> OpenAI Chat Completions protocol translation,
// sampling parameter normalization, and SSE block state machine for local MLX adapters.

const {
  contentText,
  parseListenPort,
  parsePositiveNumber,
} = require('./proxy-common.js');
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

const DEFAULT_MAX_IMAGE_RGB_BYTES = 200 * 1024 * 1024;
const FALLBACK_IMAGE_RGB_BYTES = 4 * 1024 * 1024;
const OMITTED_IMAGE_TEXT = '[Earlier image omitted by crouter to stay within local vision RGB budget]';

function parseMaxImageRgbBytes(raw) {
  if (raw === undefined) return DEFAULT_MAX_IMAGE_RGB_BYTES;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error('MLX_MAX_IMAGE_RGB_BYTES must be a non-negative integer');
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new Error('MLX_MAX_IMAGE_RGB_BYTES must be a non-negative integer');
  }
  return value;
}

function parseDataImageHeaderBytes(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const commaIdx = url.indexOf(',');
  if (commaIdx === -1) return null;
  const meta = url.slice(5, commaIdx);
  const data = url.slice(commaIdx + 1);
  const isBase64 = /;base64/i.test(meta);
  if (!isBase64) return { mime: meta.split(';')[0].toLowerCase(), buf: Buffer.from(decodeURIComponent(data), 'utf8') };
  const clean = data.replace(/\s+/g, '');
  const headerB64 = clean.slice(0, Math.min(clean.length, 65536));
  const buf = Buffer.from(headerB64, 'base64');
  const decodedLen = Math.floor((clean.length * 3) / 4) - (clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0);
  const mime = meta.split(';')[0].toLowerCase();
  return { mime, buf, decodedLen: Math.max(decodedLen, buf.length) };
}

function parseWebpDimensions(buf) {
  if (buf.length < 16) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunkType = buf.toString('ascii', 12, 16);
  if (chunkType === 'VP8 ' && buf.length >= 30) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === 'VP8L' && buf.length >= 25) {
    const b0 = buf[21];
    const b1 = buf[22];
    const b2 = buf[23];
    const b3 = buf[24];
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < buf.length) {
    if (buf[offset] !== 0xff) { offset += 1; continue; }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}

function estimateImageRgbBytes(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) {
    return FALLBACK_IMAGE_RGB_BYTES;
  }
  const parsed = parseDataImageHeaderBytes(url);
  if (!parsed) return FALLBACK_IMAGE_RGB_BYTES;
  const { mime, buf, decodedLen } = parsed;

  if ((mime === 'image/png' || (!mime && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50)) && buf.length >= 24) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return width * height * 3;
    }
  }

  if (mime === 'image/jpeg' || mime === 'image/jpg' || (!mime && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8)) {
    const dims = parseJpegDimensions(buf);
    if (dims) return dims.width * dims.height * 3;
  }

  if ((mime === 'image/gif' || (!mime && buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF')) && buf.length >= 10) {
    const sig = buf.toString('ascii', 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return width * height * 3;
    }
  }

  if (mime === 'image/webp' || (!mime && buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF')) {
    const dims = parseWebpDimensions(buf);
    if (dims) return dims.width * dims.height * 3;
  }

  return Math.max(decodedLen * 4, FALLBACK_IMAGE_RGB_BYTES);
}

function trimMessagesImageRgbBudget(messages, maxImageRgbBytes) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  if (maxImageRgbBytes === 0) return messages;
  const budget = typeof maxImageRgbBytes === 'number' ? maxImageRgbBytes : DEFAULT_MAX_IMAGE_RGB_BYTES;

  const imageEntries = [];
  let totalRgb = 0;
  for (let mIdx = 0; mIdx < messages.length; mIdx += 1) {
    const msg = messages[mIdx];
    if (!msg || !Array.isArray(msg.content)) continue;
    for (let cIdx = 0; cIdx < msg.content.length; cIdx += 1) {
      const item = msg.content[cIdx];
      if (item?.type === 'image_url' && typeof item.image_url?.url === 'string') {
        const rgb = estimateImageRgbBytes(item.image_url.url);
        imageEntries.push({ mIdx, cIdx, rgb });
        totalRgb += rgb;
      }
    }
  }

  if (imageEntries.length === 0 || totalRgb <= budget) return messages;

  const keepSet = new Set();
  let keptRgb = 0;
  for (let i = imageEntries.length - 1; i >= 0; i -= 1) {
    const entry = imageEntries[i];
    if (keptRgb + entry.rgb <= budget) {
      keepSet.add(`${entry.mIdx}:${entry.cIdx}`);
      keptRgb += entry.rgb;
    }
  }

  const dropByMsg = new Map();
  for (const entry of imageEntries) {
    const key = `${entry.mIdx}:${entry.cIdx}`;
    if (!keepSet.has(key)) {
      if (!dropByMsg.has(entry.mIdx)) dropByMsg.set(entry.mIdx, new Set());
      dropByMsg.get(entry.mIdx).add(entry.cIdx);
    }
  }

  return messages.map((msg, mIdx) => {
    const droppedIndices = dropByMsg.get(mIdx);
    if (!droppedIndices || !Array.isArray(msg.content)) return msg;
    const nextContent = msg.content.map((item, cIdx) => (
      droppedIndices.has(cIdx)
        ? { type: 'text', text: OMITTED_IMAGE_TEXT }
        : item
    ));
    const allText = nextContent.every((item) => item?.type === 'text' && typeof item.text === 'string');
    return {
      ...msg,
      content: allText ? nextContent.map((item) => item.text).join('\n') : nextContent,
    };
  });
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
  if (config.allowAnyModel) return true;
  if (requestedModel === config.model) return true;
  return !config.inheritDefaults && Boolean(config.upstreamModel);
}

function toOpenAI(request, config = resolveMlxConfig()) {
  const rawMessages = [];
  const system = contentText(request.system);
  if (system) rawMessages.push({ role: 'system', content: system });
  rawMessages.push(...convertMessages(request.messages));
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
    // Preserve explicit single-call requests; leave older backends' defaults
    // untouched when the caller does not require serial tool use.
    if (request.tool_choice?.disable_parallel_tool_use === true) {
      converted.parallel_tool_calls = false;
    }
  }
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
  withRuntimeModelPolicy,
};
