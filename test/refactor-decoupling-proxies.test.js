'use strict';
// Loopback HTTP proxy integration tests split from refactor-decoupling.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter, once} = require('node:events');
const http = require('node:http');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const proxyCommon = require('../lib/proxy-common.js');
const mlxCodec = require('../lib/anthropic-openai-codec.js');
const ollamaCodec = require('../lib/ollama-request-codec.js');
const ROOT = path.resolve(__dirname, '..');
const mlxModuleUrl = pathToFileURL(path.join(ROOT, 'lib/anthropic-openai-proxy.mjs')).href;
const ollamaModuleUrl = pathToFileURL(path.join(ROOT, 'lib/ollama-heartbeat-proxy.mjs')).href;

async function startServer(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function sendHttp({port, method = 'POST', url = '/v1/messages', headers = {}, body}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: url,
      headers: {
        'content-type': 'application/json',
        ...(payload !== undefined ? {'content-length': Buffer.byteLength(payload)} : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('anthropic-openai-proxy: codec parity, error passthrough, empty/mid-stream errors, and client abort socket cleanup', async (t) => {
  const mlx = await import(mlxModuleUrl);
  assert.equal(mlx.toOpenAI, mlxCodec.toOpenAI);
  assert.equal(mlx.resolveMlxConfig, mlxCodec.resolveMlxConfig);

  const inheritedConfig = mlx.resolveMlxConfig(['node', 'proxy', '--model', 'ternary-bonsai-2.5-27b'], {
    MLX_INHERIT_DEFAULTS: '1',
    MLX_UPSTREAM_MODEL: '/native/Bonsai25',
    MLX_TEMPERATURE: '99',
    MLX_MAX_OUTPUT_TOKENS: '999',
  });
  const minimal = mlx.toOpenAI({
    model: 'ternary-bonsai-2.5-27b',
    temperature: 0,
    messages: [{role: 'user', content: 'hi'}],
  }, inheritedConfig);
  assert.deepEqual(minimal, {
    model: '/native/Bonsai25',
    messages: [{role: 'user', content: 'hi'}],
    stream: false,
    temperature: 0,
  });

  let mode = 'reply';
  let nextReply = {status: 200, headers: {'content-type': 'application/json'}, body: '{}'};
  let upstreamHits = 0;
  let activeUpstreamSockets = 0;
  let lastUpstreamClosedBeforeFinish = false;

  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.once('close', () => {
      lastUpstreamClosedBeforeFinish = !res.writableFinished;
    });
    req.resume();
    req.on('end', () => {
      if (mode === 'hold-stream') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
        return;
      }
      if (mode === 'truncate-stream') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (mode === 'midstream-error') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        res.end('data: {"error":{"message":"KV cache exhausted","type":"overloaded_error","code":529}}\n\n');
        return;
      }
      res.writeHead(nextReply.status, nextReply.headers);
      res.end(nextReply.body);
    });
  });
  upstream.on('connection', (socket) => {
    activeUpstreamSockets += 1;
    socket.once('close', () => { activeUpstreamSockets -= 1; });
  });

  const upstreamPort = await startServer(upstream);
  const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
    MLX_UPSTREAM_HOST: '127.0.0.1',
    MLX_UPSTREAM_PORT: String(upstreamPort),
    MLX_MODEL: 'qwen3.8-27b',
    MLX_HEARTBEAT_INTERVAL_MS: '50',
  }));
  const adapterPort = await startServer(adapter);
  t.after(async () => {
    await closeServer(adapter);
    await closeServer(upstream);
  });

  // A tool block can begin before the generation hits its token limit.
  // Report that limit rather than inviting the client to use incomplete input.
  const reasons = [];
  for (const finished of ['length', 'tool_calls']) {
    const tool = {index: 0, type: 'function', id: 'call_1', function: {
      name: 'lookup', arguments: finished === 'length' ? '{"term":' : '{"term":"bridge"}',
    }};
    for (const stream of [false, true]) {
      const chunks = [
        {choices: [{delta: {tool_calls: [tool]}}]},
        {choices: [{delta: {}, finish_reason: finished}]},
      ];
      nextReply = {
        status: 200,
        headers: {'content-type': stream ? 'text/event-stream' : 'application/json'},
        body: stream ? chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n'
          : JSON.stringify({choices: [{message: {tool_calls: [tool]}, finish_reason: finished}]}),
      };
      const reply = await sendHttp({port: adapterPort, body: {
        model: 'qwen3.8-27b', stream, messages: [{role: 'user', content: 'look up bridge'}],
      }});
      assert.equal(reply.status, 200);
      if (stream) {
        const events = reply.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        assert.equal(events.find(e => e.type === 'content_block_start').content_block.name, 'lookup');
        reasons.push(events.find(e => e.type === 'message_delta').delta.stop_reason);
      } else {
        const result = JSON.parse(reply.text);
        assert.equal(result.content[0].name, 'lookup');
        reasons.push(result.stop_reason);
      }
    }
  }
  assert.deepEqual(reasons, ['max_tokens', 'max_tokens', 'tool_use', 'tool_use']);

  // 1. 429 Retry-After passthrough on non-streaming request.
  nextReply = {
    status: 429,
    headers: {'content-type': 'application/json', 'retry-after': '30'},
    body: JSON.stringify({error: {message: 'local queue saturated'}}),
  };
  const nonStream429 = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: false, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.equal(nonStream429.status, 429);
  assert.equal(nonStream429.headers['retry-after'], '30');
  assert.deepEqual(JSON.parse(nonStream429.text), {
    type: 'error',
    error: {type: 'rate_limit_error', message: 'MLX returned HTTP 429: local queue saturated'},
  });

  // 2. Empty non-streaming response is rejected cleanly as 502.
  nextReply = {status: 200, headers: {'content-type': 'application/json'}, body: '   '};
  const emptyJson = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: false, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.equal(emptyJson.status, 502);
  assert.match(emptyJson.text, /Empty MLX response/);

  // 3. Mid-stream OpenAI/MLX error packet closes open block and emits SSE error instead of fake end_turn.
  mode = 'midstream-error';
  const midError = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.match(midError.text, /event: content_block_stop/);
  assert.match(midError.text, /event: error\ndata: .*"overloaded_error".*KV cache exhausted/);
  assert.doesNotMatch(midError.text, /event: message_stop/);

  // 4. Premature upstream TCP reset mid-stream closes open thinking block with signature and emits SSE error without hanging.
  mode = 'truncate-stream';
  const truncated = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.match(truncated.text, /"signature_delta"/);
  assert.match(truncated.text, /event: content_block_stop/);
  assert.match(truncated.text, /event: error/);
  assert.doesNotMatch(truncated.text, /event: message_stop/);

  // 5. Aborting client upload mid-body never contacts upstream; aborting active stream tears down upstream socket cleanly.
  const hitsBeforePartial = upstreamHits;
  await new Promise((resolve) => {
    const partial = http.request({
      host: '127.0.0.1',
      port: adapterPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json', 'content-length': '200'},
    });
    partial.on('error', () => {});
    partial.write('{"model":"qwen3.8-27b"');
    setTimeout(() => {
      partial.destroy();
      setTimeout(resolve, 40);
    }, 20);
  });
  assert.equal(upstreamHits, hitsBeforePartial, 'aborted client upload must not send upstream request');

  mode = 'hold-stream';
  lastUpstreamClosedBeforeFinish = false;
  await new Promise((resolve, reject) => {
    const controller = new AbortController();
    const req = http.request({
      host: '127.0.0.1',
      port: adapterPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json'},
      signal: controller.signal,
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (chunk.includes('"first"')) controller.abort();
      });
    });
    req.on('error', (err) => {
      if (err.name === 'AbortError' || err.code === 'ABORT_ERR') resolve();
      else reject(err);
    });
    req.end(JSON.stringify({model: 'qwen3.8-27b', stream: true, messages: [{role: 'user', content: 'ping'}]}));
  });
  const deadline = Date.now() + 500;
  while ((!lastUpstreamClosedBeforeFinish || activeUpstreamSockets > 0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(lastUpstreamClosedBeforeFinish, true);
  assert.equal(activeUpstreamSockets, 0, 'cancelled stream must release upstream socket');
});

test('ollama-heartbeat-proxy: codec parity, SSE error framing, truncated upstream recovery, and client abort cleanup', async (t) => {
  const ollama = await import(ollamaModuleUrl);
  assert.equal(ollama.normalizeOllamaRequest, ollamaCodec.normalizeOllamaRequest);
  assert.equal(ollama.resolveOllamaProxyConfig, ollamaCodec.resolveOllamaProxyConfig);

  const foldSample = Buffer.from(JSON.stringify({
    model: 'qwen3.8-27b-heretic:q4',
    stream: false,
    output_config: {effort: 'max'},
    messages: [
      {role: 'user', content: 'hi'},
      {role: 'system', content: [{type: 'text', text: 'late system'}]},
    ],
  }));
  const normalized = ollama.normalizeOllamaRequest(foldSample, 'POST', '/v1/messages', {
    effortCap: 'medium',
    preserveSystemModels: new Set(),
  });
  assert.deepEqual(normalized.systemFoldTelemetry, {model: 'qwen3.8-27b-heretic:q4', system_msgs_folded: 1});
  assert.deepEqual(normalized.effortClampTelemetry, {
    requested_effort: 'max',
    effective_effort: 'medium',
    cap: 'medium',
  });

  let mode = '404';
  let upstreamRequests = 0;
  let activeSockets = 0;
  let closedBeforeFinish = false;
  const upstream = http.createServer((req, res) => {
    upstreamRequests++;
    res.once('close', () => { closedBeforeFinish = !res.writableFinished; });
    req.resume();
    req.on('end', () => {
      if (mode === 'hold') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
        return;
      }
      if (mode === 'drop-before-events') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.writeHead(404, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: "model 'missing:latest' not found"}));
    });
  });
  upstream.on('connection', (socket) => {
    activeSockets += 1;
    socket.once('close', () => { activeSockets -= 1; });
  });

  const upstreamPort = await startServer(upstream);
  const relay = ollama.createOllamaHeartbeatServer({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    heartbeatMs: 50,
    effortCap: '',
    systemOrderModels: '',
    preserveSystemModels: new Set(),
  });
  const relayPort = await startServer(relay);
  t.after(async () => {
    await closeServer(relay);
    await closeServer(upstream);
  });

  const streamError = await sendHttp({
    port: relayPort,
    body: {model: 'missing:latest', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.equal(streamError.status, 200);
  const nonCommentBlocks = streamError.text
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b && !b.startsWith(':'));
  assert.equal(nonCommentBlocks.length, 1, `unexpected extra unframed chunks: ${JSON.stringify(nonCommentBlocks)}`);
  assert.deepEqual(JSON.parse(nonCommentBlocks[0].split('\n')[1].slice(6)), {
    type: 'error',
    error: {
      type: 'not_found_error',
      message: "Ollama returned HTTP 404: model 'missing:latest' not found",
    },
  });

  // Upstream socket crash before any SSE event emits clean Anthropic SSE error rather than hanging.
  mode = 'drop-before-events';
  const dropped = await sendHttp({
    port: relayPort,
    body: {model: 'qwen3.8:27b-dflash', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.match(dropped.text, /event: error/);

  // Upstream mid-stream reset after forwarding bytes does not replay 502 JSON or hang.
  const midDropUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n');
      setTimeout(() => res.socket?.destroy(), 20);
    });
  });
  const midDropPort = await startServer(midDropUpstream);
  const midDropRelay = ollama.createOllamaHeartbeatServer({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort: midDropPort,
    heartbeatMs: 50,
    effortCap: '',
    systemOrderModels: '',
    preserveSystemModels: new Set(),
  });
  const midDropRelayPort = await startServer(midDropRelay);
  t.after(async () => {
    await closeServer(midDropRelay);
    await closeServer(midDropUpstream);
  });
  const midDropped = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: midDropRelayPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json'},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
      res.on('error', () => resolve({status: res.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.end(JSON.stringify({model: 'qwen3.8:27b-dflash', stream: true, messages: [{role: 'user', content: 'ping'}]}));
  });
  assert.equal(midDropped.status, 200);
  assert.match(midDropped.text, /content_block_delta/);
  assert.doesNotMatch(midDropped.text, /upstream response interrupted/);

  // Client cancellation tears down upstream socket immediately.
  mode = 'hold';
  closedBeforeFinish = false;
  await new Promise((resolve, reject) => {
    const controller = new AbortController();
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json'},
      signal: controller.signal,
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (chunk.includes('message_start')) controller.abort();
      });
    });
    req.on('error', (err) => {
      if (err.name === 'AbortError' || err.code === 'ABORT_ERR') resolve();
      else reject(err);
    });
    req.end(JSON.stringify({model: 'qwen3.8:27b-dflash', stream: true, messages: [{role: 'user', content: 'ping'}]}));
  });
  const deadline = Date.now() + 500;
  while ((!closedBeforeFinish || activeSockets > 0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(closedBeforeFinish, true);
  assert.equal(activeSockets, 0, 'cancelled Ollama stream must release upstream socket');

  // Avoid a hanging fixture if an oversized upload is accidentally forwarded.
  // Assert a real HTTP rejection, not a synthetic 413 on socket failure.
  mode = '404';
  const beforeOversize = upstreamRequests;
  const tooLarge = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json', 'transfer-encoding': 'chunked'},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write(Buffer.alloc(proxyCommon.DEFAULT_MAX_BODY_BYTES + 1, 120));
    req.end();
  });
  assert.equal(upstreamRequests, beforeOversize, 'an oversized body must never reach Ollama');
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(JSON.parse(tooLarge.text), {error: 'Request body too large'});

  await new Promise((resolve) => {
    const aborted = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'POST',
      path: '/v1/messages',
      headers: {'content-type': 'application/json', 'transfer-encoding': 'chunked'},
    });
    aborted.on('error', () => {});
    aborted.write('x'.repeat(proxyCommon.DEFAULT_MAX_BODY_BYTES + 1024));
    setTimeout(() => {
      aborted.destroy();
      setTimeout(resolve, 40);
    }, 15);
  });
});

test('Ollama: a streaming request does not splice an HTTP 200 JSON diagnostic into the event stream', {timeout: 10000}, async (t) => {
  const ollama = await import(ollamaModuleUrl);
  let reply;
  let preface = ' \r\n';
  let mime = 'application/json';
  let holdOpen = false;
  let released = false;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'content-type': mime});
      // A chunk of whitespace must not commit to a passthrough mode.
      res.write(preface);
      res.once('close', () => { released = !res.writableFinished; });
      setTimeout(() => {
        if (holdOpen) res.write(reply);
        else res.end(reply);
      }, 15);
    });
  });
  const upstreamPort = await startServer(upstream);
  const relay = ollama.createOllamaHeartbeatServer({
    listenHost: '127.0.0.1', listenPort: 0,
    upstreamHost: '127.0.0.1', upstreamPort, heartbeatMs: 25,
    effortCap: '', preserveSystemModels: new Set(),
  });
  const port = await startServer(relay);
  t.after(async () => { await closeServer(relay); await closeServer(upstream); });
  const request = (stream = true) => sendHttp({port, body: {
    model: 'fixture-local-model', stream, messages: [{role: 'user', content: 'fixture'}],
  }});
  function expectError(result, type, detail) {
    assert.equal(result.status, 200); // already committed for the heartbeat
    const frames = result.text.split('\n\n').filter(frame => frame && !frame.startsWith(':'));
    assert.equal(frames.length, 1, 'only a terminal error event may follow the heartbeat');
    assert.match(frames[0], /^event: error\ndata: /);
    const payload = JSON.parse(frames[0].split('\n')[1].slice(6));
    assert.equal(payload.type, 'error');
    assert.equal(payload.error.type, type);
    assert.match(payload.error.message, detail);
    assert.doesNotMatch(result.text, /private-fixture|event: message_start|event: message_stop/);
  }
  reply = JSON.stringify({error: {status: 429, message: 'local queue full', private_field: 'private-fixture'}});
  expectError(await request(), 'rate_limit_error', /local queue full/);

  // Even a UTF-8 BOM split across transport chunks must not turn JSON into SSE.
  preface = Buffer.from([0xef]);
  reply = Buffer.concat([Buffer.from([0xbb, 0xbf]), Buffer.from(JSON.stringify({error:'local failure 石桥'}))]);
  expectError(await request(), 'api_error', /local failure 石桥/);
  preface = ' \r\n';

  // The payload, not merely its claimed media type, determines whether it is
  // an event stream. Ordinary non-streaming responses are still unchanged.
  mime = 'text/event-stream';
  reply = JSON.stringify({error: {status: 403, type: 'explicit_permission', message: 'model denied'}});
  expectError(await request(), 'explicit_permission', /model denied/);
  const direct = await request(false);
  assert.equal(direct.status, 200);
  assert.equal(direct.text, ' \r\n' + reply);

  mime = 'application/json';
  reply = JSON.stringify({content: [{type: 'text', text: 'not a stream'}]});
  expectError(await request(), 'api_error', /returned JSON rather than SSE/);
  reply = '{"error": "private-fixture"';
  expectError(await request(), 'api_error', /malformed JSON rather than SSE/);
  reply = '';
  expectError(await request(), 'api_error', /ended before any events/);

  // A mislabeled but valid native SSE stream remains byte-for-byte passthrough.
  reply = 'event: message_start\r\ndata: {"type":"message_start"}\r\n\r\n' +
    'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n';
  const valid = await request();
  assert.equal(valid.status, 200);
  assert.equal(valid.text.replaceAll(': crouter-ollama-heartbeat\n\n', ''), ' \r\n' + reply);

  // Bound a diagnostic that never finishes, and verify transport cleanup.
  holdOpen = true;
  released = false;
  reply = '{"error":{"message":"' + 'x'.repeat(1024 * 1024);
  expectError(await request(), 'api_error', /oversized non-SSE response/);
  const limit = Date.now() + 2000;
  while (!released && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(released, true, 'oversized diagnostic must release its upstream');
});
