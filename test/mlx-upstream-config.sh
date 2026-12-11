#!/bin/sh
# The direct MLX adapter must preserve its configured upstream and port.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
TEST_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-mlx-upstream)
trap 'rm -rf "$TEST_DIR"' EXIT INT TERM
# Ollama's retired MLX preset no longer owns this adapter. Verify the
# supported direct adapter endpoint contract without restoring that route.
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
const upstream = http.createServer((request, response) => {
  upstreamPath = request.url;
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    upstreamModel = JSON.parse(Buffer.concat(chunks).toString()).model;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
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
    env: { ...process.env, MLX_PROXY_PORT: String(adapterPort), MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: `0${upstreamPort}` },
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
      response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    client.on('error', reject);
    client.setTimeout(2000, () => client.destroy(new Error('adapter request timed out')));
    client.end(body ? JSON.stringify(body) : undefined);
  });
  const health = await request('GET', '/health');
  assert.equal(health.upstream, `127.0.0.1:${upstreamPort}`);
  const response = await request('POST', '/v1/messages', { model: 'qwen3.8-27b', stream: false, messages: [{ role: 'user', content: 'ping' }] });
  assert.equal(response.content[0].text, 'ok');
  assert.equal(upstreamPath, '/v1/chat/completions');
  assert.equal(upstreamModel, 'qwen3.8-27b');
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

printf 'ok    direct MLX adapter upstream and port validation\n'
