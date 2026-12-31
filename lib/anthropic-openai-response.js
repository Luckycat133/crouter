'use strict';

// OpenAI Chat Completions -> Anthropic Messages response and SSE stream translation
// for local MLX / OpenAI-compatible adapters.

const {
  DEFAULT_MAX_BODY_BYTES,
  createTextBuffer,
  formatEmbeddedUpstreamError,
  writeAnthropicError,
  writeSseEvent,
} = require('./proxy-common.js');

const MAX_BUFFERED_TOOL_CALLS = 1024;
const MAX_BUFFERED_TOOL_BYTES = DEFAULT_MAX_BODY_BYTES;

function decodeToolInput(value) {
  return typeof value === 'string' ? JSON.parse(value || '{}') : value;
}

// Both response transports must agree on valid Anthropic tool input. An
// explicit token limit is incomplete generation, not permission to execute
// incomplete arguments. Retain its stop reason, but don't send invalid JSON.
function normalizeToolArguments(value, truncated) {
  try {
    // Some backends omit arguments for tools with no parameters.
    if (value === undefined || (typeof value === 'string' && !value.trim())) {
      return {input: {}, wire: ''};
    }
    const input = decodeToolInput(value);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('not an object');
    }
    const wire = typeof value === 'string' ? value : JSON.stringify(input);
    return {input, wire};
  } catch (_) {
    if (truncated) return {input: {}, wire: ''};
    // Do not echo raw function arguments (which may include private data).
    throw new Error('Invalid tool arguments: expected a complete JSON object');
  }
}

// Retain the internal convenience export for best-effort parsing. Completed
// responses use the strict normalizer above, not this fallback.
function parseInput(value) {
  try {
    const input = decodeToolInput(value);
    return input && typeof input === 'object' ? input : {};
  } catch (_) {
    return {};
  }
}

function stopReason(finishReason, hasTools) {
  // A tool delta may already exist even if generation stopped mid-argument.
  if (finishReason === 'length') return 'max_tokens';
  if (hasTools || finishReason === 'tool_calls') return 'tool_use';
  return 'end_turn';
}

function anthropicUsage(usage) {
  const cached = usage?.prompt_tokens_details?.cached_tokens || 0;
  return {
    input_tokens: Math.max(0, (usage?.prompt_tokens || 0) - cached),
    output_tokens: usage?.completion_tokens || 0,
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
      input: normalizeToolArguments(call.function?.arguments, choice.finish_reason === 'length').input,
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

function anthropicStream(response, id, modelName = 'qwen3.8-27b', {onTerminal = () => {}} = {}) {
  let blockIndex = -1;
  let openBlock = null;
  let finishReason = null;
  let usage = {};
  let done = false;
  let hasGeneration = false, bufferedToolBytes = 0;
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

  function terminate() { done = true; onTerminal(); }
  const fail = (message, status = 502, type) => {
    if (done) return;
    terminate();
    toolCalls.clear();
    closeBlock();
    writeAnthropicError(response, { status, type, message, streaming: true });
  };
  const invalid = detail => fail(`Invalid MLX stream packet: ${detail}`);
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

  const consume = (packet) => {
    if (done) return;
    if (!isObject(packet)) { invalid('expected an object'); return; }
    const embeddedError = formatEmbeddedUpstreamError('MLX', packet);
    if (embeddedError) {
      fail(embeddedError.message, embeddedError.status, embeddedError.type);
      return;
    }
    if (packet.usage) usage = packet.usage;
    // Some compatible backends send a final standalone usage packet.
    if (packet.choices === undefined && packet.usage) return;
    if (!Array.isArray(packet.choices)) { invalid('missing completion choices'); return; }
    if (packet.choices.length === 0) return;
    const choice = packet.choices[0];
    if (!isObject(choice)) { invalid('invalid completion choice'); return; }
    if (choice.finish_reason != null && typeof choice.finish_reason !== 'string') {
      invalid('invalid finish reason'); return;
    }
    if (choice.finish_reason) { finishReason = choice.finish_reason; hasGeneration = true; }
    const delta = choice.delta ?? {};
    if (!isObject(delta)) { invalid('invalid completion delta'); return; }
    const reasoningDelta = delta.reasoning || delta.reasoning_content;
    for (const value of [reasoningDelta, delta.content]) {
      if (value != null && typeof value !== 'string') { invalid('non-text completion delta'); return; }
    }
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) { invalid('invalid tool deltas'); return; }
    if (reasoningDelta) {
      hasGeneration = true;
      ensureBlock('thinking');
      writeSseEvent(response, 'content_block_delta', {
        type: 'content_block_delta', index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoningDelta },
      });
    }
    if (delta.content) {
      hasGeneration = true;
      ensureBlock('text');
      writeSseEvent(response, 'content_block_delta', {
        type: 'content_block_delta', index: blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      });
    }
    for (const item of delta.tool_calls || []) {
      if (!isObject(item) || (item.function != null && !isObject(item.function)) ||
          (item.id != null && typeof item.id !== 'string') ||
          (item.function?.name != null && typeof item.function.name !== 'string')) {
        invalid('invalid tool delta'); return;
      }
      const key = Number.isInteger(item.index) ? item.index : toolCalls.size;
      if (!toolCalls.has(key) && toolCalls.size >= MAX_BUFFERED_TOOL_CALLS) {
        fail('MLX buffered tool-call count exceeds limit'); return;
      }
      const current = toolCalls.get(key) || {id: '', name: createTextBuffer(), arguments: createTextBuffer()};
      const nextId = item.id || current.id;
      const nameFragment = item.function?.name || '';
      const fragment = item.function?.arguments;
      // Some compatible servers send a complete object instead of text.
      const argsFragment = fragment === undefined ? '' :
        (typeof fragment === 'string' ? fragment : JSON.stringify(fragment));
      const nextBytes = bufferedToolBytes + Buffer.byteLength(nextId) - Buffer.byteLength(current.id) +
        Buffer.byteLength(nameFragment) + Buffer.byteLength(argsFragment);
      if (nextBytes > MAX_BUFFERED_TOOL_BYTES) {
        fail('MLX buffered tool arguments exceed byte limit'); return;
      }
      bufferedToolBytes = nextBytes;
      current.id = nextId;
      current.name.append(nameFragment);
      current.arguments.append(argsFragment);
      toolCalls.set(key, current);
      hasGeneration = true;
    }
  };

  const finish = () => {
    if (done) return;
    if (!hasGeneration) { fail('MLX stream ended before generation completed'); return; }
    let calls;
    try {
      // Validate the entire pending batch before emitting its first tool_use.
      // Never expose the first valid tool as executable when another is corrupt.
      calls = [...toolCalls.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({
        index, id: call.id, name: call.name.take(),
        wire: normalizeToolArguments(call.arguments.take(), finishReason === 'length').wire,
      }));
    } catch (error) {
      fail(error.message);
      return;
    }
    terminate();
    toolCalls.clear();
    closeBlock();
    for (const {index, id, name, wire} of calls) {
      blockIndex += 1;
      writeSseEvent(response, 'content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'tool_use',
          id: id || `call_${index}`,
          name: name || 'unknown_tool',
          input: {},
        },
      });
      if (wire) {
        writeSseEvent(response, 'content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: wire },
        });
      }
      writeSseEvent(response, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    }
    writeSseEvent(response, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason(finishReason, calls.length > 0), stop_sequence: null },
      usage: anthropicUsage(usage),
    });
    writeSseEvent(response, 'message_stop', { type: 'message_stop' });
    if (!response.destroyed && !response.writableEnded) response.end();
  };

  // A complete HTTP body can still be a truncated generation. Without the
  // sentinel, only a real finish_reason makes buffered tool calls safe to emit.
  function finishAtEof() {
    if (finishReason) finish();
    else fail('MLX stream ended before generation completed', 502);
  }

  return { consume, fail, finish, finishAtEof, isDone: () => done };
}

module.exports = {
  anthropicStream,
  anthropicUsage,
  parseInput,
  stopReason,
  toAnthropic,
};
