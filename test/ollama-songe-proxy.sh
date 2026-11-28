#!/bin/sh
# Exercise the Songe bridge with a loopback fixture, without running a model.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
[ -n "$NODE_BIN" ] || { printf 'skip  node not available\n'; exit 0; }

CROUTER_TEST_ROOT=$ROOT_DIR "$NODE_BIN" --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';

const requests = [];
const usage = {
  prompt_tokens: 52, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 },
};
const expectedUsage = {
  input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 40, cache_creation_input_tokens: 0,
};
const upstream = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const completion = JSON.parse(body);
  requests.push({ path: request.url, body: completion });
  if (!completion.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: completion.model, usage,
      choices: [{ message: { content: 'fixture reply' }, finish_reason: 'stop' }],
    }));
    return;
  }
  const packets = [
    { model: completion.model, choices: [{ delta: { tool_calls: [{
      index: 0, id: 'tool_1', function: { name: 'read_fixture', arguments: '{"filename":' },
    }] } }] },
    { choices: [{ delta: { tool_calls: [{
      index: 0, function: { arguments: '"example.txt"}' },
    }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(packets.map(packet => `data: ${JSON.stringify(packet)}\n\n`).join('') + 'data: [DONE]\n\n');
});

const host = '127.0.0.1';
let adapter;
try {
  upstream.listen(0, host);
  await once(upstream, 'listening');
  adapter = spawn(process.execPath, [
    `${process.env.CROUTER_TEST_ROOT}/lib/anthropic-openai-proxy.mjs`,
  ], {
    env: {
      ...process.env,
      OLLAMA_SONGE_ADAPTER: '1',
      MLX_PROXY_HOST: host,
      MLX_PROXY_PORT: '0',
      MLX_UPSTREAM_HOST: host,
      MLX_UPSTREAM_PORT: String(upstream.address().port),
      MLX_INHERIT_DEFAULTS: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [startup] = await Promise.race([
    once(adapter.stdout, 'data'),
    once(adapter, 'exit').then(([code]) => { throw new Error(`adapter exited before startup (${code})`); }),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('adapter startup timed out')), 5000).unref();
    }),
  ]);

  const listener = /^Songe Anthropic adapter listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n$/.exec(startup.toString());
  assert.ok(listener, 'publish the session-owned loopback URL after binding');
  const baseURL = listener[1];
  const health = await fetch(`${baseURL}/health`, { signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, 'crouter-ollama-songe-adapter');

  const send = (model, extra = {}) => fetch(`${baseURL}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model, max_tokens: 128, messages: [{ role: 'user', content: 'fixture prompt' }], ...extra,
    }),
    signal: AbortSignal.timeout(5000),
  });
  const standard = 'songe/qwen3.8-27b-dflash';
  const abliterated = 'songe/qwen3.8-abliterated-27b-dflash';
  for (const [model, expected] of [
    ['qwen3.8:27b-dflash', standard],
    ['dflash/qwen3.8-27b', standard],
    ['dflash/qwen3.8-27b:latest', standard],
    ['qwen3.8-abliterated:27b-dflash', abliterated],
    ['abliterated-dflash/qwen3.8-27b', abliterated],
    ['abliterated-dflash/qwen3.8-27b:latest', abliterated],
  ]) {
    const result = await send(model);
    assert.equal(result.status, 200, model);
    const message = await result.json();
    assert.equal(message.model, model, 'preserve the caller’s model ID for usage tracking');
    assert.deepEqual(message.usage, expectedUsage);
    assert.deepEqual(message.content, [{ type: 'text', text: 'fixture reply' }]);
    assert.equal(requests.at(-1).path, '/v1/chat/completions');
    assert.equal(requests.at(-1).body.model, expected);
    assert.deepEqual(requests.at(-1).body.messages, [{ role: 'user', content: 'fixture prompt' }]);
  }

  const pricedModel = 'abliterated-dflash/qwen3.8-27b';
  const toolResponse = await send(pricedModel, {
    stream: true,
    tools: [{ name: 'read_fixture', input_schema: { type: 'object' } }],
  });
  assert.equal(toolResponse.status, 200);
  const events = (await toolResponse.text()).split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
  const event = type => events.find(item => item.type === type);
  assert.equal(event('message_start').message.model, pricedModel);
  assert.deepEqual(event('content_block_start').content_block, {
    type: 'tool_use', id: 'tool_1', name: 'read_fixture', input: {},
  });
  assert.equal(event('content_block_delta').delta.partial_json, '{"filename":"example.txt"}');
  assert.equal(event('message_delta').delta.stop_reason, 'tool_use');
  assert.deepEqual(event('message_delta').usage, expectedUsage);
  assert.equal(events.at(-1).type, 'message_stop');
  assert.equal(requests.at(-1).body.model, abliterated);
  assert.equal(requests.at(-1).body.tools[0].function.name, 'read_fixture');
  assert.equal(requests.at(-1).body.stream_options.include_usage, true);
  assert.equal(requests.at(-1).body.reasoning_effort, 'medium');

  const before = requests.length;
  const rejected = await send('qwen3.6-hauhau:35b-a3b', { stream: true });
  assert.equal(rejected.status, 400);
  await rejected.text();
  assert.equal(requests.length, before, 'unrelated models must not reach Songe');
  console.log('ok    Songe bridge preserves Claude model IDs, usage and streamed tool calls');
} finally {
  if (adapter && adapter.exitCode === null && adapter.signalCode === null) {
    const exited = once(adapter, 'exit');
    adapter.kill('SIGKILL');
    await exited;
  }
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
NODE
