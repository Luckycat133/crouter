'use strict';

// OpenAI Chat Completions -> Anthropic Messages response and SSE stream translation
// for local MLX / OpenAI-compatible adapters.

const {
  formatUpstreamError,
  writeAnthropicError,
  writeSseEvent,
} = require('./proxy-common.js');

function parseInput(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Invalid tool arguments');
  }
  return parsed;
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
  const choice = Array.isArray(response?.choices) && response.choices[0];
  const message = choice?.message;
  if (response?.error || choice?.finish_reason === 'error' ||
      !message || typeof message !== 'object' || Array.isArray(message)) {
    throw new TypeError('Invalid completion message');
  }
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls) || (!calls.length && choice.finish_reason === 'tool_calls')) {
    throw new TypeError('Invalid tool calls');
  }
  const content = [];
  const reasoning = message.reasoning || message.reasoning_content;
  if ((reasoning != null && typeof reasoning !== 'string')
      || (message.content != null && typeof message.content !== 'string')) {
    throw new TypeError('Invalid completion text');
  }
  // Explicitly empty content with a final reason is valid; missing output is not.
  if (!reasoning && !message.content && !calls.length &&
      (!choice.finish_reason || !Object.hasOwn(message, 'content'))) {
    throw new TypeError('Incomplete completion');
  }
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: 'local-mlx' });
  if (message.content) content.push({ type: 'text', text: message.content });
  for (const call of calls) {
    if (typeof call?.function?.name !== 'string' || !call.function.name.trim()) {
      throw new TypeError('Missing tool name');
    }
    content.push({
      type: 'tool_use',
      id: call.id || `call_${content.length}`,
      name: call.function.name,
      input: parseInput(call.function.arguments),
    });
  }
  return {
    id: response.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: modelName,
    content,
    stop_reason: stopReason(choice.finish_reason, calls.length > 0),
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
    if (choice.finish_reason === 'error') return fail('MLX stream reported an error');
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
    const calls = delta.tool_calls ?? [];
    if (!Array.isArray(calls)) return fail('Invalid MLX stream tool calls');
    for (const item of calls) {
      const fn = item?.function;
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          (item.index != null && (!Number.isSafeInteger(item.index) || item.index < 0)) ||
          (item.id != null && typeof item.id !== 'string') ||
          (fn != null && (typeof fn !== 'object' || Array.isArray(fn))) ||
          (fn?.name != null && typeof fn.name !== 'string') ||
          (fn?.arguments != null && typeof fn.arguments !== 'string')) {
        return fail('Invalid MLX stream tool fragment');
      }
      const key = item.index ?? toolCalls.size;
      const current = toolCalls.get(key) || { id: '', name: '', arguments: '' };
      if (item.id) current.id = item.id;
      if (fn?.name) current.name += fn.name;
      if (fn?.arguments) current.arguments += fn.arguments;
      toolCalls.set(key, current);
    }
  };

  const finish = () => {
    if (done) return;
    // A heartbeat, usage packet or [DONE] alone is not a completion.
    if (blockIndex < 0 && !toolCalls.size && !finishReason) {
      fail('Empty MLX stream response');
      return;
    }
    // Tool arguments can span packets. Validate the entire batch before a
    // client can act on even the first call; forward the original JSON bytes.
    if ((!toolCalls.size && finishReason === 'tool_calls') ||
        (toolCalls.size && (finishReason === 'length' || finishReason === 'content_filter'))) {
      return fail('Incomplete MLX stream tool calls');
    }
    for (const call of toolCalls.values()) {
      if (!call.name.trim()) return fail('Missing MLX stream tool name');
      let input;
      try {
        input = JSON.parse(call.arguments);
      } catch (_) {
        // JSON parser diagnostics can include the original arguments.
        return fail('Invalid MLX stream tool arguments');
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return fail('Invalid MLX stream tool arguments');
      }
    }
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
          name: call.name,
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
  parseInput,
  stopReason,
  toAnthropic,
};
