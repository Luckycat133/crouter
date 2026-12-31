import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { analyzeTrailingToolLoop, applyToolLoopGuard } from '../lib/tool-loop-guard.mjs';
import { createMlxAdapterServer } from '../lib/anthropic-openai-proxy.mjs';

function makeLoopMessages(count, { sameArgs = true, sameResult = true } = {}) {
  const messages = [{ role: 'user', content: 'run check' }];
  for (let i = 0; i < count; i += 1) {
    const callId = `call_${i}`;
    const args = sameArgs ? '{"cmd":"status"}' : JSON.stringify({ cmd: `status_${i}` });
    const result = sameResult ? '(Bash completed with no output)' : `tick ${i}`;
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'Bash', arguments: args } }] });
    messages.push({ role: 'tool', tool_call_id: callId, content: result });
  }
  return messages;
}

test('pass on normal non-repeating tool turns', () => {
  const messages = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{"cmd":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'Read', arguments: '{"path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'hello' },
  ];
  const res = applyToolLoopGuard({ messages, temperature: 0.2 });
  assert.equal(res.action, 'pass');
  assert.equal(res.repeatCount, 1);
  assert.equal(res.payload.temperature, 0.2);
});

test('pass on polling with changing output (zero false positives)', () => {
  const messages = makeLoopMessages(6, { sameArgs: true, sameResult: false });
  const analysis = analyzeTrailingToolLoop(messages);
  assert.equal(analysis.repeatCount, 1);
  const res = applyToolLoopGuard({ messages, temperature: 0.2 });
  assert.equal(res.action, 'pass');
});

test('nudge on 3-4 consecutive identical turns and bump temperature to 0.8', () => {
  for (const count of [3, 4]) {
    const messages = makeLoopMessages(count);
    const res = applyToolLoopGuard({ messages, temperature: 0.2 });
    assert.equal(res.action, 'nudge');
    assert.equal(res.repeatCount, count);
    assert.equal(res.payload.temperature, 0.8);
    assert.match(res.payload.messages.at(-1).content, /\[crouter-loop-guard\]/);
  }
});

test('break on 5+ consecutive identical turns', () => {
  const messages = makeLoopMessages(5);
  const res = applyToolLoopGuard({ messages, temperature: 0.2 });
  assert.equal(res.action, 'break');
  assert.equal(res.repeatCount, 5);
  assert.match(res.message, /Bash/);
});

test('an earlier loop must not block a fresh instruction or bridge a new round', () => {
  const messages = makeLoopMessages(5);
  messages.push({ role: 'user', content: 'Now try a different task' });
  assert.equal(applyToolLoopGuard({messages}).action, 'pass');
  messages.push(...makeLoopMessages(1).slice(1));
  assert.equal(applyToolLoopGuard({messages}).action, 'pass');
});

test('opt-out env CROUTER_TOOL_LOOP_GUARD=0 disables guard', () => {
  const prev = process.env.CROUTER_TOOL_LOOP_GUARD;
  process.env.CROUTER_TOOL_LOOP_GUARD = '0';
  try {
    const res = applyToolLoopGuard({ messages: makeLoopMessages(6), temperature: 0.2 });
    assert.equal(res.action, 'pass');
  } finally {
    if (prev === undefined) delete process.env.CROUTER_TOOL_LOOP_GUARD;
    else process.env.CROUTER_TOOL_LOOP_GUARD = prev;
  }
});

test('proxy integration: nudge, local JSON/SSE break, and recovery on a fresh instruction', async () => {
  let upstreamHits = 0;
  let forwarded;
  const fakeUpstream = http.createServer(async (req, res) => {
    upstreamHits += 1;
    let body = '';
    for await (const chunk of req) body += chunk;
    forwarded = JSON.parse(body);
    res.end(JSON.stringify({choices: [{message: {content: 'upstream'}}]}));
  });
  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
  const upPort = fakeUpstream.address().port;

  const adapter = createMlxAdapterServer({
    upstreamHost: '127.0.0.1',
    upstreamPort: upPort,
    model: 'qwen3.8-27b',
    heartbeatMs: 60000,
  });
  await new Promise((r) => adapter.listen(0, '127.0.0.1', r));
  const port = adapter.address().port;

  const anthropicMessages = [];
  for (let i = 0; i < 5; i += 1) {
    anthropicMessages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t_${i}`, name: 'Bash', input: { cmd: 'ls' } }] });
    anthropicMessages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t_${i}`, content: 'same' }] });
  }

  try {
    const nonStream = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.8-27b', stream: false, messages: anthropicMessages }),
    });
    assert.equal(nonStream.status, 200);
    const json = await nonStream.json();
    assert.equal(json.type, 'message');
    assert.match(json.content[0].text, /Loop guard stopped execution/);
    assert.equal(json.stop_reason, 'end_turn');
    assert.equal(json.usage.output_tokens, 0);

    const streamRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.8-27b', stream: true, messages: anthropicMessages }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.match(sseText, /event: message_start/);
    assert.match(sseText, /Loop guard stopped execution/);
    assert.match(sseText, /event: message_stop/);
    assert.equal(upstreamHits, 0);

    const send = async (messages) => {
      const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({model: 'qwen3.8-27b', temperature: 0.1, messages}),
      });
      assert.equal((await reply.json()).content[0].text, 'upstream');
    };
    await send(anthropicMessages.slice(0, 6));
    assert.equal(forwarded.temperature, 0.8);
    assert.match(forwarded.messages.find((m) => m.tool_call_id === 't_2').content, /crouter-loop-guard/);
    await send([...anthropicMessages, {role: 'user', content: 'new instruction'}]);
    assert.equal(forwarded.temperature, 0.1);
    assert.equal(forwarded.messages.at(-1).content, 'new instruction');
    const mixed = structuredClone(anthropicMessages);
    mixed.at(-1).content.push({type: 'text', text: 'another instruction'});
    await send(mixed);
    assert.equal(forwarded.messages.at(-1).content, 'another instruction');
    assert.equal(upstreamHits, 3);
  } finally {
    adapter.close();
    fakeUpstream.close();
  }
});
