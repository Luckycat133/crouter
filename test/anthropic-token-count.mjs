import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const requests = [];
const upstream = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  requests.push({ path: request.url, body: JSON.parse(body) });
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ id: 'fixture', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 1 } }));
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const upstreamPort = upstream.address().port;
const reservation = http.createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const proxyPort = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const child = spawn(process.execPath, [fileURLToPath(new URL('../lib/anthropic-openai-proxy.mjs', import.meta.url))], {
  env: { PATH: process.env.PATH, HOME: process.env.HOME,
    MLX_PROXY_PORT: String(proxyPort), MLX_UPSTREAM_HOST: '127.0.0.1',
    MLX_UPSTREAM_PORT: String(upstreamPort), MLX_MODEL: 'qwen4-fixture', MLX_INHERIT_DEFAULTS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk; });
const base = `http://127.0.0.1:${proxyPort}`;
async function post(path, body) {
  return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
}
try {
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => { throw new Error(`Adapter exited: ${stderr}`); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Adapter startup timed out')), 5000); timer.unref(); }),
  ]);
  const input = { model: 'qwen4-fixture', system: 'Coding instructions',
    messages: [{ role: 'user', content: '检查缓存 and fix the function' }] };
  const count = await post('/v1/messages/count_tokens?beta=true', input);
  assert.equal(count.status, 200);
  assert.equal(count.headers.get('x-crouter-token-count'), 'estimate');
  const result = await count.json();
  assert.ok(Number.isInteger(result.input_tokens) && result.input_tokens > 0);
  assert.deepEqual(requests, []); // No implicit 65K-token generation or GPU load.
  const withOutput = await post('/v1/messages/count_tokens', { ...input, stream: true, max_tokens: 100000 });
  assert.deepEqual(await withOutput.json(), result);
  const tools = await post('/v1/messages/count_tokens', { ...input,
    tools: [{ name: 'Read', description: 'Read a local file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }] });
  assert.ok((await tools.json()).input_tokens > result.input_tokens);
  assert.equal((await post('/v1/messages/count_tokens', { ...input, model: 'other' })).status, 400);
  assert.equal((await post('/v1/messages/count_tokens', { model: input.model })).status, 400);
  assert.equal((await post('/v1/messages/count_tokens', null)).status, 400);
  for (const type of ['image', 'video', 'document']) {
    const media = { type, source: { type: 'base64', data: 'eA=='.repeat(1000) } };
    for (const block of [media, { type: 'tool_result', tool_use_id: 'read', content: [media] }]) {
      assert.equal((await post('/v1/messages/count_tokens', { ...input,
        messages: [{ role: 'user', content: [block] }] })).status, 400);
    }
  }
  assert.equal((await post('/v1/messages/count_tokens/extra', input)).status, 404);
  assert.equal((await post('/v1/messages-anything', input)).status, 404);
  assert.equal((await fetch(base + '/v1/messages/count_tokens')).status, 404);
  assert.deepEqual(requests, []);
  const generated = await post('/v1/messages?beta=true', { ...input, max_tokens: 8 });
  assert.equal(generated.status, 200);
  assert.equal((await generated.json()).content[0].text, 'ok');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].body.max_tokens, 8);
  await new Promise(resolve => upstream.close(resolve));
  assert.deepEqual(await (await post('/v1/messages/count_tokens', input)).json(), result);
  assert.equal(requests.length, 1); // Counting also works with an offline upstream.
  console.log('ok    token counting stays local and message routes match exactly');
} finally {
  upstream.closeAllConnections();
  upstream.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
}
