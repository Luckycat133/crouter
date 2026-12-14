'use strict';
// Offline unit and loopback HTTP regressions for Round 1 + Round 2 decoupled modules,
// Retry-After dual-format boundaries, streaming cancellation socket/cooldown hygiene,
// empty/truncated SSE recovery, and pure archive/catalog codecs.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const http = require('node:http');
const {once} = require('node:events');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const proxyCommon = require('../lib/proxy-common.js');
const mlxCodec = require('../lib/anthropic-openai-codec.js');
const ollamaCodec = require('../lib/ollama-request-codec.js');
const migrationArchive = require('../lib/migration-archive.js');
const catalogModels = require('../lib/catalog-models.js');
const {buildCandidates, dualCandidates} = require('../lib/route-build.js');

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

test('proxy-common: SSE frame parser handles CRLF, bare CR, multi-line data JSON, batched lines, comments and flush', () => {
  const packets = [];
  const malformed = [];
  const parser = proxyCommon.createSseDataParser(
    (packet) => packets.push(packet),
    (_err, raw) => malformed.push(raw),
  );
  parser.push(': keepalive comment\r\nevent: delta\r\ndata: {"seq":1}\r\n\r\ndata: {"se');
  parser.push('q":2}\r\rdata: {"seq":\ndata: 3}\n\ndata: {"seq":4}\ndata: {"seq":5}\n\n');
  parser.push('data: {broken-json}\n\ndata: [DONE]\n\ndata: {"seq":6,"final":true}');
  assert.deepEqual(packets, [{seq: 1}, {seq: 2}, {seq: 3}, {seq: 4}, {seq: 5}]);
  assert.deepEqual(malformed, ['{broken-json}']);
  parser.flush();
  assert.deepEqual(packets, [{seq: 1}, {seq: 2}, {seq: 3}, {seq: 4}, {seq: 5}, {seq: 6, final: true}]);
});

test('proxy-common: SSE framing is invariant to CRLF splits across chunks and empty pushes', () => {
  for (const newline of ['\r\n', '\r', '\n']) {
    const wire = [
      ': keepalive', 'data: {"seq":', 'data: 1}', '',
      'data: {"seq":2}', 'data: {"seq":3}', '', 'data: [DONE]', '', 'data: {"seq":4}',
    ].join(newline);
    const check = (chunks) => {
      const seen = [];
      const parser = proxyCommon.createSseDataParser(
        (packet) => seen.push(packet.seq),
        (_error, raw) => seen.push(raw),
      );
      for (const chunk of chunks) parser.push(chunk);
      assert.deepEqual(seen, [1, 2, 3]);
      parser.flush();
      parser.flush();
      assert.deepEqual(seen, [1, 2, 3, 4]);
    };
    for (let i = 0; i <= wire.length; i++) check([wire.slice(0, i), '', wire.slice(i)]);
    check([...wire]);
  }
});

test('proxy-common: Retry-After supports numeric seconds, RFC 9110 HTTP-date formats, mixed case, and rejects garbage/overflow', () => {
  const fixedNow = Date.parse('2026-12-04T18:00:00Z');
  assert.equal(proxyCommon.retryAfterMs({'retry-after': '12'}, fixedNow), 12_000);
  assert.equal(proxyCommon.retryAfterMs({'Retry-After': '1.25'}, fixedNow), 1_250);
  assert.equal(proxyCommon.retryAfterMs({'RETRY-AFTER': ['7', '99']}, fixedNow), 7_000);
  assert.equal(proxyCommon.retryAfterMs(new Headers({'Retry-After': '4'}), fixedNow), 4_000);

  // All three RFC 9110 HTTP-date representations + ISO-8601.
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'Fri, 04 Dec 2026 18:01:30 GMT'}, fixedNow), 90_000);
  assert.equal(proxyCommon.retryAfterMs({'Retry-After': 'Friday, 04-Dec-26 18:00:45 GMT'}, fixedNow), 45_000);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'Fri Dec  4 18:00:10 2026 GMT'}, fixedNow), 10_000);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': '2026-12-04T18:02:00Z'}, fixedNow), 120_000);

  // Past dates, negative values, V8 bare-year traps, and numeric overflow.
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'Fri, 04 Dec 2026 17:59:00 GMT'}, fixedNow), 0);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': '-10'}, fixedNow), 0);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'retry in 2099'}, fixedNow), 0);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'foo 3000'}, fixedNow), 0);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': '9'.repeat(400)}, fixedNow), proxyCommon.MAX_RETRY_AFTER_MS);
  assert.equal(proxyCommon.retryAfterMs({'retry-after': 'Fri, 04 Dec 2099 18:00:00 GMT'}, fixedNow), proxyCommon.MAX_RETRY_AFTER_MS);

  // Calling without explicit `now` never produces NaN or bricks candidate cooldown.
  const withoutNow = proxyCommon.retryAfterMs({'retry-after': '2'});
  assert.equal(withoutNow, 2_000);
  const cooldown = proxyCommon.createCandidateCooldown(2, '100');
  cooldown.fail(0, {'Retry-After': '9'.repeat(400)});
  assert.deepEqual(cooldown.order(), [1, 0]);
});

test('proxy-common: createRequestScope cleans up all per-request listeners on keep-alive sockets', () => {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.writableFinished = false;
  res.writableEnded = false;
  res.destroyed = false;

  for (let i = 0; i < 20; i += 1) {
    res.writableFinished = false;
    const scope = proxyCommon.createRequestScope(req, res);
    assert.equal(scope.cancelled(), false);
    res.writableFinished = true;
    res.emit('finish');
    assert.equal(scope.cancelled(), false);
    assert.equal(scope.stopped(), true);
  }
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('finish'), 0);
  assert.equal(req.listenerCount('error'), 1, 'only singleton noop error guard remains');
  assert.equal(res.listenerCount('error'), 1, 'only singleton noop error guard remains');
});

test('proxy-common: upstream HTTP status codes map to Anthropic error types and preserve upstream detail', () => {
  const cases = [
    [400, '{"error":"invalid max_tokens"}', 'invalid_request_error', 'MLX returned HTTP 400: invalid max_tokens'],
    [401, '{"error":{"message":"bad key"}}', 'authentication_error', 'MLX returned HTTP 401: bad key'],
    [403, '{"message":"forbidden"}', 'permission_error', 'MLX returned HTTP 403: forbidden'],
    [404, '{"error":"model not found"}', 'not_found_error', 'MLX returned HTTP 404: model not found'],
    [413, 'context window exceeded', 'request_too_large', 'MLX returned HTTP 413: context window exceeded'],
    [422, '{"error":{"type":"custom_validation","message":"bad tool schema"}}', 'custom_validation', 'MLX returned HTTP 422: bad tool schema'],
    [429, '{"error":"quota exceeded"}', 'rate_limit_error', 'MLX returned HTTP 429: quota exceeded'],
    [503, 'service unavailable', 'api_error', 'MLX returned HTTP 503: service unavailable'],
    [529, '', 'overloaded_error', 'MLX returned HTTP 529'],
  ];
  for (const [status, raw, expectedType, expectedMessage] of cases) {
    const formatted = proxyCommon.formatUpstreamError('MLX', status, raw);
    assert.equal(formatted.status, status);
    assert.equal(formatted.type, expectedType);
    assert.equal(formatted.message, expectedMessage);
  }
});

test('catalog-models & migration-archive: pure decoupled CJS modules enforce filtering, crypto and rebase invariants', () => {
  const blocked = catalogModels.blockedModelSet('retired-a retired-b');
  const seeds = catalogModels.declaredSeedModels(
    'qwen3.8-27b retired-a qwen3.8-27b bad!model cached-1',
    blocked,
    new Set(['cached-1']),
  );
  assert.deepEqual(seeds, ['qwen3.8-27b']);

  const manifest = {
    format: 1,
    source: {
      root: '/old/crouter',
      home: '/Users/alice',
      state: '/old/crouter/.state',
      userState: '/Users/alice/.local/state/crouter',
    },
    files: [
      {area: 'root', name: 'config.sh', data: Buffer.from("STATE_DIR='/old/crouter/.state'\n").toString('base64')},
      {area: 'registry', name: 'demo.tsv', data: Buffer.from('plan\tdemo-plan-2\n').toString('base64')},
      {area: 'user', name: 'selection', data: Buffer.from('demo\n').toString('base64')},
    ],
    keys: [{service: 'demo-plan-2', value: 'sk-secret-123'}],
    env: [{name: 'DEMO_KEY', value: "a'b"}],
    notes: ['verified'],
  };
  migrationArchive.validate(manifest);
  const sealed = migrationArchive.seal(manifest, 'correct-horse-battery-staple');
  const opened = migrationArchive.open(sealed, 'correct-horse-battery-staple');
  assert.deepEqual(opened, manifest);
  assert.throws(() => migrationArchive.open(sealed, 'wrong-passphrase-123'), /incorrect password/);

  const rebased = migrationArchive.remapPaths(
    "export STATE_DIR='/old/crouter/.state/custom'\nCLAUDE_BIN=\"/Users/alice/bin/claude\"\n",
    manifest.source,
    {
      root: '/new/crouter',
      home: '/Users/bob',
      state: '/new/crouter/.state',
      userState: '/Users/bob/.local/state/crouter',
    },
  );
  assert.match(rebased, /export STATE_DIR='\/new\/crouter\/\.state\/custom'/);
  assert.match(rebased, /CLAUDE_BIN='\/Users\/bob\/bin\/claude'/);
  assert.equal(
    migrationArchive.environmentShell(manifest),
    'if [ "${DEMO_KEY+set}" != set ]; then export DEMO_KEY=\'a\'\\\'\'b\'; fi\n',
  );
});

test('route-build: dualCandidates and buildCandidates share dual-source ordering and Bonsai local guard', () => {
  const saved = {...process.env};
  try {
    Object.assign(process.env, {
      CR_SURFACE_CANDIDATES: '',
      CR_KEYPOOL_KEYS: '',
      CR_DEFAULT_URL: 'http://127.0.0.1:11439',
      CR_DEFAULT_TYPE: 'bearer',
      CR_DEFAULT_TOKEN: 'def-tok',
      CR_API_URL: 'http://127.0.0.1:11439',
      CR_API_TYPE: 'x-api-key',
      CR_API_KEY: 'api-tok',
      CR_EXPLICIT_API: '1',
      CR_AUTH_MODE: 'env',
      CR_BONSAI_LOCAL_GUARD: '1',
      CR_BONSAI_EXPLICIT_DEFAULT_URL: 'https://custom.invalid',
      CR_BONSAI_EXPLICIT_API_URL: '',
    });
    const dual = dualCandidates();
    assert.deepEqual(dual, [
      {url: 'http://127.0.0.1:11439', type: 'bearer', token: 'def-tok', label: 'default-account'},
      {url: 'http://127.0.0.1:11439', type: 'x-api-key', token: 'api-tok', label: 'api-key'},
    ]);
    const unified = buildCandidates();
    assert.equal(unified.length, 2);
    assert.equal(unified[0].local_owner, undefined, 'explicit DEFAULT_URL disables implicit local_owner');
    assert.equal(unified[1].local_owner, true, 'implicit Bonsai 2.5 API candidate keeps local_owner guard');
    assert.equal(unified[0].auth.type, 'bearer');
    assert.equal(unified[1].auth.type, 'x-api-key');
  } finally {
    process.env = saved;
  }
});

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

test('anthropic-openai-proxy: preserve split SSE data and fail on damaged streams without replay', {timeout: 5000}, async (t) => {
  const mlx = await import(mlxModuleUrl);
  let requests = 0;
  let reply;
  const upstream = http.createServer((req, res) => {
    requests++;
    req.resume();
    req.once('end', () => {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      reply(res);
    });
  });
  const upstreamPort = await startServer(upstream);
  t.after(() => closeServer(upstream));
  const model = 'qwen3.8-27b';
  const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
    MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort), MLX_MODEL: model,
  }));
  const port = await startServer(adapter);
  t.after(() => closeServer(adapter));
  async function read(write) {
    const initial = requests;
    reply = write;
    const {status, text} = await sendHttp({
      port, body: {model, stream: true, messages: [{role: 'user', content: 'ping'}]},
    });
    assert.equal(status, 200);
    assert.equal(requests, initial + 1);
    return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  }

  await t.test('split multiline text is returned once', async () => {
    const events = await read((res) => {
      res.write('data: {"choices":[\r');
      setTimeout(() => res.end('\ndata: {"delta":{"content":"风"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n'), 20);
    });
    assert.deepEqual(events.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text), ['风']);
    assert.equal(events.at(-1).type, 'message_stop');
  });
  await t.test('split upstream error remains an error instead of a successful stop', async () => {
    const events = await read((res) => {
      res.write('data: {"error":\r');
      setTimeout(() => res.end('\ndata: {"message":"queue full","code":429}}\r\n\r\n'), 20);
    });
    assert.equal(events.at(-1).error?.type, 'rate_limit_error');
    assert.match(events.at(-1).error.message, /queue full/);
    assert.ok(!events.some((e) => e.type === 'message_stop'));
  });
  await t.test('a malformed packet cannot release a pending tool call or later text', async () => {
    const events = await read((res) => res.end(
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"example"}}]}}]}\n\n' +
      'data: {not-json}\n\ndata: {"choices":[{"delta":{"content":"late"}}]}\n\n',
    ));
    assert.deepEqual(events.map((e) => e.type),
      ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'error']);
    assert.equal(events[2].delta.text, 'partial');
    assert.equal(events.at(-1).error.type, 'api_error');
    assert.doesNotMatch(events.at(-1).error.message, /not-json/);
  });
  await t.test('empty, metadata-only and truncated final packets never report success', async () => {
    for (const data of ['', ': heartbeat\n\ndata: [DONE]\n\n', 'data: {"choices":[],"usage":{"completion_tokens":0}}\n\n',
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"choices":']) {
      const events = await read((res) => res.end(data));
      assert.equal(events.at(-1).type, 'error');
      assert.ok(!events.some((e) => e.type === 'message_stop'));
    }
  });
  await t.test('an explicit empty completion followed by usage remains valid', async () => {
    const events = await read((res) => res.end(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: {"choices":[],"usage":{"completion_tokens":4}}\n\ndata: [DONE]\n\n',
    ));
    assert.equal(events.at(-2).usage.output_tokens, 4);
    assert.equal(events.at(-1).type, 'message_stop');
  });
});

test('MLX stream: validate all assembled tool calls before emitting any', async (t) => {
  const mlx = await import(mlxModuleUrl);
  let reply, hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end(reply);
    });
  });
  const upstreamPort = await startServer(upstream);
  t.after(() => closeServer(upstream));
  const model = 'fixture';
  const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
    MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort), MLX_MODEL: model,
  }));
  const port = await startServer(adapter);
  t.after(() => closeServer(adapter));
  const call = (index, name, args) => ({index, function: {name, arguments: args}});
  const send = async (batches, reason = 'tool_calls') => {
    const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({choices: [{delta, finish_reason}]}) + '\n\n';
    reply = frame({content: 'prefix'}) + batches.map(tool_calls => frame({tool_calls})).join('') +
      frame({}, reason) + 'data: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n';
    const before = hits;
    const {status, text} = await sendHttp({
      port, body: {model, stream: true, messages: [{role: 'user', content: 'ping'}]},
    });
    assert.equal(status, 200); // Streaming headers were already committed.
    assert.equal(hits, before + 1);
    return text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  };
  const good = call(0, 'lookup', '{}');
  for (const [label, batches, reason] of [
    ['unfinished arguments', [[call(0, 'lookup', '{"private":')]]],
    ['truncated second call', [[good, call(1, 'other', '{"private":')]], 'length'],
    ['array instead of an object', [[call(0, 'lookup', '[]')]]],
    ['null instead of an object', [[call(0, 'lookup', 'null')]]],
    ['no arguments', [[call(0, 'lookup')]]],
    ['empty name', [[call(0, '  ', '{}')]]],
    ['no function', [[{index: 0}]]],
    ['non-string name', [[call(0, 10, '{}')]]],
    ['wrong fragment type', [[good], [call(0, undefined, false)]]],
    ['empty tool finish', []],
    ['malformed collection', [{index: 0}]],
    ['bad item', [[null]]],
    ['invalid index', [[call(-1, 'lookup', '{}')]]],
    ['token limit despite balanced arguments', [[good]], 'length'],
    ['content filtered even with buffered calls', [[good]], 'content_filter'],
    ['upstream error with stale call', [[good]], 'error'],
  ]) {
    await t.test(label, async () => {
      const events = await send(batches, reason);
      assert.deepEqual(events.map(e => e.type), [
        'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'error',
      ]);
      assert.equal(events[2].delta.text, 'prefix');
      assert.equal(events.at(-1).error.type, 'api_error');
      assert.doesNotMatch(events.at(-1).error.message, /private/);
    });
  }
  await t.test('interleaved valid fragments preserve order, raw JSON, IDs and usage', async () => {
    const events = await send([
      [{...call(1, 'oth', ''), id: 'second'}, call(0, 'look', '{"key": ')],
      [call(0, 'up', '"风"}'), call(1, 'er', '{}')],
    ]);
    const blocks = events.filter(e => e.content_block?.type === 'tool_use');
    assert.deepEqual(blocks.map(e => [e.index, e.content_block.id, e.content_block.name]),
      [[1, 'call_0', 'lookup'], [2, 'second', 'other']]);
    assert.deepEqual(events.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json),
      ['{"key": "风"}', '{}']);
    assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
    assert.equal(events.at(-2).usage.output_tokens, 9);
    assert.equal(events.at(-1).type, 'message_stop');
  });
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
  let activeSockets = 0;
  let closedBeforeFinish = false;
  const upstream = http.createServer((req, res) => {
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
});

test('MLX non-streaming: distinguish HTTP-200 failures from valid completions', async (t) => {
  const mlx = await import(mlxModuleUrl);
  let reply;
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'content-type': 'application/json', 'retry-after': '17'});
      res.end(JSON.stringify(reply));
    });
  });
  const upstreamPort = await startServer(upstream);
  const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
    MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort), MLX_MODEL: 'fixture',
  }));
  const port = await startServer(adapter);
  t.after(async () => { await closeServer(adapter); await closeServer(upstream); });

  const send = async (packet) => {
    reply = packet;
    const before = hits;
    const result = await sendHttp({
      port, body: {model: 'fixture', stream: false, messages: [{role: 'user', content: 'ping'}]},
    });
    assert.equal(hits, before + 1, 'do not replay the request');
    return {...result, body: JSON.parse(result.text)};
  };
  const completion = (message, finish_reason = 'stop') => ({choices: [{message, finish_reason}]});
  const tool = (args) => ({id: 'id1', type: 'function', function: {name: 'fixture', arguments: args}});
  const cases = [
    ['rate limit', {error: {code: '429', message: 'busy'}}, 429, 'rate_limit_error', 'busy'],
    ['symbolic code with status', {error: {code: 'overloaded', status: 529, message: 'busy'}}, 529, 'overloaded_error', 'busy'],
    ['provider error type', {error: {code: 422, type: 'validation_error', message: 'schema'}}, 422, 'validation_error', 'schema'],
    ['non-HTTP code', {error: {code: 204, message: 'failed'}}, 502, 'api_error', 'failed'],
    ['string error', {error: 'offline'}, 502, 'api_error', 'offline'],
    ['error wins over stale content', {...completion({content: 'hidden'}), error: {code: 500, debug: 'hidden'}}, 500],
    ['missing choices', {}],
    ['usage only', {choices: [], usage: {completion_tokens: 7}}],
    ['missing message', {choices: [{finish_reason: 'stop'}]}],
    ['incomplete message', {choices: [{message: {role: 'assistant'}}]}],
    ['error finish with stale text', completion({content: 'hidden'}, 'error')],
    ['empty message object', completion({})],
    ['non-text content', completion({content: {debug: 'hidden'}})],
    ['tool finish without calls', completion({content: null}, 'tool_calls')],
    ['truncated arguments', completion({tool_calls: [tool('{"hidden":')]}, 'tool_calls')],
    ['array arguments', completion({tool_calls: [tool('[]')]}, 'tool_calls')],
    ['missing function', completion({tool_calls: [{id: 'id1'}]}, 'tool_calls')],
    ['one bad call invalidates packet', completion({tool_calls: [tool('{}'), tool('null')]}, 'tool_calls')],
  ];
  for (const [label, packet, status = 502, type = 'api_error', detail] of cases) {
    await t.test(label, async () => {
      const result = await send(packet);
      assert.equal(result.status, status);
      assert.equal(result.body.type, 'error');
      assert.equal(result.body.error.type, type);
      if (detail) assert.ok(result.body.error.message.includes(detail));
      if (status === 429) assert.equal(result.headers['retry-after'], '17');
      assert.doesNotMatch(result.text, /hidden|tool_use|end_turn/);
    });
  }
  await t.test('successful text, reasoning, explicit empty stop and tool calls still work', async () => {
    const text = await send({...completion({content: '你好', reasoning_content: 'step'}), error: null});
    assert.equal(text.status, 200);
    assert.equal(text.body.content[0].thinking, 'step');
    assert.equal(text.body.content[1].text, '你好');
    assert.equal((await send(completion({content: ''}))).body.stop_reason, 'end_turn');
    assert.equal((await send(completion({content: null}, 'length'))).body.stop_reason, 'max_tokens');
    for (const input of ['{"n":1}', {n: 1}]) {
      const tools = await send(completion({content: null, tool_calls: [tool(input)]}, 'tool_calls'));
      assert.equal(tools.status, 200);
      assert.deepEqual(tools.body.content, [{type: 'tool_use', name: 'fixture', id: 'id1', input: {n: 1}}]);
    }
  });
});
