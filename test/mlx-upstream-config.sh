#!/bin/sh
# The MLX Anthropic adapter validates upstream port config and routes to the configured upstream.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node 2>/dev/null || true)}

if [ -n "$NODE_BIN" ]; then
  CROUTER_TEST_ROOT=$ROOT_DIR "$NODE_BIN" --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const path = `${process.env.CROUTER_TEST_ROOT}/lib/anthropic-openai-proxy.mjs`;
for (const invalid of ['0', '65536', 'abc', '1.5', '1e3']) {
  const result = spawnSync(process.execPath, [path], {
    env: { ...process.env, MLX_UPSTREAM_PORT: invalid }, encoding: 'utf8', timeout: 2000,
  });
  assert.notEqual(result.status, 0, `accepted ${invalid}`);
  assert.match(result.stderr, /MLX_UPSTREAM_PORT must be an integer from 1 to 65535/);
}

let upstreamPath = '';
let upstreamModel = '';
let upstreamReply = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
const upstream = http.createServer((request, response) => {
  upstreamPath = request.url;
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    upstreamModel = JSON.parse(Buffer.concat(chunks).toString()).model;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(upstreamReply));
  });
});
let child;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamPort = upstream.address().port;

  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const adapterPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  child = spawn(process.execPath, [path], {
    env: { ...process.env, MLX_PROXY_PORT: String(adapterPort), MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk.toString(); });
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(([code]) => { throw new Error(`adapter exited (${code}): ${error}`); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('adapter startup timed out')), 2000)),
  ]);

  const request = (method, route, body) => new Promise((resolve, reject) => {
    const client = http.request({ host: '127.0.0.1', port: adapterPort, method, path: route, headers: { 'content-type': 'application/json' } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    client.on('error', reject);
    client.setTimeout(2000, () => client.destroy(new Error('adapter request timed out')));
    client.end(body ? JSON.stringify(body) : undefined);
  });
  const health = await request('GET', '/health');
  assert.equal(health.body.upstream, `127.0.0.1:${upstreamPort}`);
  const send = () => request('POST', '/v1/messages', { model: 'qwen3.8-27b', stream: false, messages: [{ role: 'user', content: 'ping' }] });
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.body.content[0].text, 'ok');
  assert.equal(upstreamPath, '/v1/chat/completions');
  assert.equal(upstreamModel, 'qwen3.8-27b');

  // A provider can report failure inside an otherwise successful HTTP frame.
  for (const [error, code, kind, detail] of [
    [{ code: 429, message: 'queue is full' }, 429, 'rate_limit_error', 'queue is full'],
    [{ code: 'model_offline', message: 'engine unavailable' }, 502, 'api_error', 'engine unavailable'],
  ]) {
    upstreamReply = { error };
    const result = await send();
    assert.equal(result.status, code);
    assert.equal(result.body.type, 'error');
    assert.equal(result.body.error.type, kind);
    assert.ok(result.body.error.message.includes(detail));
  }
  upstreamReply = { choices: [] };
  assert.equal((await send()).status, 502);
  // Empty but genuine assistant messages are not provider failures.
  upstreamReply = { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] };
  const empty = await send();
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.content, []);
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 1000);
    await exited;
    clearTimeout(timeout);
  }
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
NODE
fi

printf 'ok    MLX adapter upstream and port validation\n'
