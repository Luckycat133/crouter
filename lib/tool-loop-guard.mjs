// Pure runtime guard against multi-turn identical tool-call loops.

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? (b.text || '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractTurns(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const callsById = new Map();
  const turns = [];

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!msg || typeof msg !== 'object') continue;

    if (msg.role === 'assistant') {
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const id = tc.id || `call_${i}`;
          callsById.set(id, { name: tc.function?.name || 'unknown', args: canonicalJson(safeParse(tc.function?.arguments)) });
        }
      }
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b?.type === 'tool_use') {
            const id = b.id || `use_${i}`;
            callsById.set(id, { name: b.name || 'unknown', args: canonicalJson(b.input ?? {}) });
          }
        }
      }
    } else if (msg.role === 'tool') {
      const call = callsById.get(msg.tool_call_id);
      if (call) turns.push({ ...call, result: extractText(msg.content).trim(), msgIndex: i, kind: 'openai' });
    } else if (msg.role === 'user' && Array.isArray(msg.content)) {
      for (let bi = 0; bi < msg.content.length; bi += 1) {
        const b = msg.content[bi];
        if (b?.type === 'tool_result') {
          const call = callsById.get(b.tool_use_id);
          if (call) turns.push({ ...call, result: extractText(b.content).trim(), msgIndex: i, blockIndex: bi, kind: 'anthropic' });
        }
      }
    }
  }
  return turns;
}

function safeParse(raw) {
  if (typeof raw !== 'string') return raw ?? {};
  try { return JSON.parse(raw || '{}'); } catch { return raw; }
}

// A new instruction, parallel batch or media result must not be mistaken
// for another identical turn just because its extracted text matches.
function plainResult(message) {
  if (message.role === 'tool') return typeof message.content === 'string';
  if (!Array.isArray(message.content) || message.content.length !== 1) return false;
  const result = message.content[0];
  if (result?.type !== 'tool_result') return false;
  return typeof result.content === 'string' || (Array.isArray(result.content) &&
    result.content.every((block) => typeof block === 'string' || block?.type === 'text'));
}

export function analyzeTrailingToolLoop(messages) {
  const turns = extractTurns(messages);
  const last = turns[turns.length - 1];
  if (!last || last.msgIndex !== messages.length - 1 || !plainResult(messages[last.msgIndex])) {
    return { repeatCount: 0, toolName: null, lastTurn: null };
  }
  let repeatCount = 1;
  for (let i = turns.length - 2; i >= 0; i -= 1) {
    const prev = turns[i];
    if (prev.msgIndex + 2 !== turns[i + 1].msgIndex || !plainResult(messages[prev.msgIndex])) break;
    if (prev.name === last.name && prev.args === last.args && prev.result === last.result) {
      repeatCount += 1;
    } else {
      break;
    }
  }
  return { repeatCount, toolName: last.name, lastTurn: last };
}

export function applyToolLoopGuard(payload, options = {}) {
  const enabled = options.enabled ?? (process.env.CROUTER_TOOL_LOOP_GUARD !== '0');
  const nudgeThreshold = options.nudgeThreshold ?? 3;
  const breakThreshold = options.breakThreshold ?? 5;
  const bumpTemperature = options.bumpTemperature ?? 0.8;

  const messages = payload?.messages;
  const { repeatCount, toolName, lastTurn } = analyzeTrailingToolLoop(messages);
  if (!enabled || repeatCount < nudgeThreshold) {
    return { action: 'pass', repeatCount, toolName, payload };
  }

  if (repeatCount >= breakThreshold) {
    return {
      action: 'break',
      repeatCount,
      toolName,
      message: `Loop guard stopped execution: identical tool call "${toolName}" repeated ${repeatCount} consecutive times with unchanged output.`,
    };
  }

  const cloned = structuredClone(payload);
  const note = `\n[crouter-loop-guard] You have already executed this exact tool call ${repeatCount} consecutive times with identical output. Do NOT call it again; try a different command/approach or report the result to the user.`;
  if (lastTurn && Array.isArray(cloned.messages)) {
    const msg = cloned.messages[lastTurn.msgIndex];
    if (lastTurn.kind === 'openai' && msg) {
      msg.content = `${extractText(msg.content)}${note}`;
    } else if (lastTurn.kind === 'anthropic' && msg && Array.isArray(msg.content)) {
      const block = msg.content[lastTurn.blockIndex];
      if (block) {
        block.content = typeof block.content === 'string' ? `${block.content}${note}` : `${extractText(block.content)}${note}`;
      }
    }
  }
  const currentTemp = typeof cloned.temperature === 'number' ? cloned.temperature : 0;
  cloned.temperature = Math.max(currentTemp, bumpTemperature);
  return { action: 'nudge', repeatCount, toolName, payload: cloned };
}
