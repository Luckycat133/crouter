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

test('proxy-common: SSE packets do not depend on where a CRLF stream is split', () => {
  const wire = 'data: {"text":\r\ndata: "叮当"}\r\n\r\ndata: {"n":2}\r\rdata: {"n":3}';
  const inputs = [Array.from(wire)];
  for (let i = 0; i <= wire.length; i++) inputs.push([wire.slice(0, i), '', wire.slice(i)]);
  for (const chunks of inputs) {
    const packets = [], errors = [];
    const parser = proxyCommon.createSseDataParser(v => packets.push(v), e => errors.push(e));
    for (const chunk of chunks) parser.push(chunk);
    parser.flush();
    assert.deepEqual(errors, []);
    assert.deepEqual(packets, [{text: '叮当'}, {n: 2}, {n: 3}]);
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
  assert.deepEqual(cooldown.order(), [1]);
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

test('MLX sampling forwards explicit zero temperature and top_k unless deployment overrides them', () => {
  const base = {model: 'local', messages: [{role: 'user', content: 'Sample.'}]};
  const defaults = mlxCodec.resolveMlxConfig([], {});
  const overrides = mlxCodec.resolveMlxConfig([], {MLX_TEMPERATURE: '0.4', MLX_TOP_K: '3'});
  for (const stream of [false, true]) {
    const sample = (fields, config = defaults) => mlxCodec.toOpenAI({...base, stream, ...fields}, config);
    const explicit = {temperature: 0, top_k: 7};
    assert.equal(sample(explicit).temperature, 0);
    assert.equal(sample(explicit).top_k, 7);
    assert.equal(sample({top_k: 0}).top_k, 0);
    assert.equal(sample({}).temperature, 0.7);
    assert.equal(Object.hasOwn(sample({}), 'top_k'), false);
    assert.equal(sample(explicit, overrides).temperature, 0.4);
    assert.equal(sample(explicit, overrides).top_k, 3);
    for (const temperature of [null, '0', -1, NaN, Infinity]) assert.equal(sample({temperature}).temperature, 0.7);
    for (const top_k of [null, '7', -1, 1.5, NaN, Infinity, 2 ** 53]) assert.equal(Object.hasOwn(sample({top_k}), 'top_k'), false);
  }
});

test('MLX tool translation forwards explicit single-call limits without changing defaults', () => {
  const request = {messages: [{role: 'user', content: 'Read one entry.'}], tools: [{name: 'read_entry'}]};
  for (const stream of [true, false]) {
    const convert = (tool_choice, overrides = {}) => mlxCodec.toOpenAI(
      {...request, stream, tool_choice, ...overrides}, {model: 'local'},
    );
    for (const [choice, expected] of [
      [{type: 'auto'}, 'auto'],
      [{type: 'any'}, 'required'],
      [{type: 'tool', name: 'read_entry'}, {type: 'function', function: {name: 'read_entry'}}],
    ]) {
      const restricted = convert({...choice, disable_parallel_tool_use: true});
      assert.deepEqual(restricted.tool_choice, expected);
      assert.equal(restricted.parallel_tool_calls, false);
      for (const unrestricted of [choice, {...choice, disable_parallel_tool_use: false}]) {
        assert.equal(Object.hasOwn(convert(unrestricted), 'parallel_tool_calls'), false);
      }
    }
    assert.equal(Object.hasOwn(convert(undefined), 'parallel_tool_calls'), false);
    assert.equal(Object.hasOwn(convert({type: 'auto', disable_parallel_tool_use: true}, {tools: []}), 'parallel_tool_calls'), false);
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
        const wire = events.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join('');
        assert.deepEqual(JSON.parse(wire || '{}'), finished === 'length' ? {} : {term:'bridge'});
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

test('proxy-common: raw SSE heartbeat gate recognizes LF, CRLF, bare CR and partial lines', () => {
  const gate = proxyCommon.createSseFrameBoundary();
  assert.equal(gate.canWriteHeartbeat(), true);
  for (const [chunk, expected] of [
    ['event: x\r', false], ['\ndata: x\r\n', false],
    ['\r', false], ['\n', true],
    ['data: y\r\r', false], ['next', false], ['\r', false], ['\n\n', true],
    ['\n', true], ['data: z\n\npartial', false], ['\n\n', true],
  ]) {
    gate.observe(Buffer.from(chunk));
    assert.equal(gate.canWriteHeartbeat(), expected, JSON.stringify(chunk));
  }
});

test('ollama-heartbeat-proxy: heartbeats cannot split upstream UTF-8, CRLF, or an unfinished SSE event', {timeout: 10000}, async (t) => {
  const ollama = await import(ollamaModuleUrl);
  let peer;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      peer = res;
      res.writeHead(200, {'content-type': 'text/event-stream'});
    });
  });
  const upstreamPort = await startServer(upstream);
  const relay = ollama.createOllamaHeartbeatServer({
    listenHost: '127.0.0.1', listenPort: 0,
    upstreamHost: '127.0.0.1', upstreamPort, heartbeatMs: 25,
    effortCap: '', preserveSystemModels: new Set(),
  });
  const relayPort = await startServer(relay);
  const heartbeat = Buffer.from(': crouter-ollama-heartbeat\n\n');
  const chunks = [];
  const received = () => Buffer.concat(chunks);
  const nap = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  async function until(condition, detail) {
    const limit = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < limit, detail);
      await nap(5);
    }
  }

  const client = http.request({
    host: '127.0.0.1', port: relayPort, method: 'POST', path: '/v1/messages',
    headers: {'content-type': 'application/json'},
  });
  const complete = new Promise((resolve, reject) => {
    client.on('response', res => {
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', resolve);
      res.on('error', reject);
    });
    client.on('error', reject);
  });
  complete.catch(() => {}); // cleanup may interrupt a failing assertion
  t.after(async () => {
    client.destroy();
    await closeServer(relay);
    await closeServer(upstream);
  });
  client.end(JSON.stringify({model: 'qwen3.8:27b-dflash', stream: true, messages: []}));

  await until(() => peer && received().length >= heartbeat.length * 2, 'heartbeats while backend is still silent');

  const firstFrame = Buffer.from('event: content_block_delta\r\ndata: {"delta":{"text":"石桥"}}\r\n\r\n');
  const unicodeSplit = firstFrame.indexOf(Buffer.from('石')) + 1; // split a multibyte codepoint
  async function holdUnfinished(fragment, label) {
    const offset = received().length;
    peer.write(fragment);
    await until(() => received().subarray(offset).includes(fragment), 'upstream must forward ' + label);
    const before = received();
    await nap(125); // five heartbeat periods while the event is incomplete
    assert.deepEqual(received(), before, 'unexpected heartbeat inside ' + label);
  }
  await holdUnfinished(firstFrame.subarray(0, unicodeSplit), 'a split UTF-8 character');
  await holdUnfinished(firstFrame.subarray(unicodeSplit, -1), 'a split CRLF terminator');
  const offset = received().length;
  peer.write(firstFrame.subarray(-1)); // last LF closes frame
  await until(() => received().subarray(offset).includes(Buffer.concat([firstFrame.subarray(-1), heartbeat])),
    'heartbeat must resume once the frame is complete');

  const secondFrame = Buffer.from('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  await holdUnfinished(secondFrame.subarray(0, -1), 'an open SSE data event after a complete line');
  peer.end(secondFrame.subarray(-1));
  await complete;

  // Remove the separately tested, complete heartbeat frames, without decoding
  // split transport chunks first. All actual upstream bytes must be preserved.
  const wire = received();
  const upstreamParts = [];
  let start = 0;
  for (let at; (at = wire.indexOf(heartbeat, start)) >= 0;) {
    upstreamParts.push(wire.subarray(start, at));
    start = at + heartbeat.length;
  }
  upstreamParts.push(wire.subarray(start));
  assert.deepEqual(Buffer.concat(upstreamParts), Buffer.concat([firstFrame, secondFrame]));
});

for (const stream of [false, true]) {
  test(`MLX ${stream ? 'stream' : 'JSON'}: completed tools reject invalid arguments before emitting any tool block`, async (t) => {
    const mlx = await import(mlxModuleUrl);
    let reply;
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {'content-type': stream ? 'text/event-stream' : 'application/json'});
        res.end(reply);
      });
    });
    const upstreamPort = await startServer(upstream);
    const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
      MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort),
      MLX_MODEL: 'qwen3.8-27b', MLX_HEARTBEAT_INTERVAL_MS: '50',
    }));
    const port = await startServer(adapter);
    t.after(async () => { await closeServer(adapter); await closeServer(upstream); });

    const tool = (index, args) => ({
      index, type: 'function', id: `call_${index}`, function: {name: `fixture_${index}`, arguments: args},
    });
    function response(calls, finishReason, deltas) {
      if (!stream) {
        return JSON.stringify({choices: [{message: {tool_calls: calls}, finish_reason: finishReason}]});
      }
      const packets = (deltas || [calls]).map(tool_calls => ({choices: [{delta: {tool_calls}}]}));
      packets.push({choices: [{delta: {}, finish_reason: finishReason}]});
      return packets.map(packet => 'data: ' + JSON.stringify(packet) + '\n\n').join('') + 'data: [DONE]\n\n';
    }
    async function request() {
      return sendHttp({port, body: {
        model: 'qwen3.8-27b', stream, messages: [{role: 'user', content: 'fixture'}],
      }});
    }
    const eventsOf = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const badCases = ['{"fixture-secret":', 'null', '["not-an-object"]', 7, null]
      .map(bad => ({bad, reason:'tool_calls'}));
    if (stream) {
      // The same validation applies to both normal SSE termination paths.
      badCases.push({bad:'{"fixture-secret":', reason:null});
      badCases.push({bad:'{"fixture-secret":', reason:'tool_calls', eof:true});
    } else {
      badCases.push({bad:'{"fixture-secret":', reason:'stop'});
    }
    for (const {bad, reason, eof} of badCases) {
      reply = response([tool(0, '{"query":"valid"}'), tool(1, bad)], reason);
      if (eof) reply = reply.replace('data: [DONE]\n\n', '');
      const result = await request();
      if (stream) {
        assert.equal(result.status, 200); // heartbeat committed the SSE response
        const events = eventsOf(result.text);
        assert.equal(events.at(-1).type, 'error', 'invalid completed arguments must not look successful');
        assert.match(events.at(-1).error.message, /tool arguments/i);
        assert.equal(events.filter(e => e.type === 'error').length, 1);
        assert.ok(!events.some(e => e.content_block?.type === 'tool_use' ||
          e.type === 'message_delta' || e.type === 'message_stop'), 'the whole invalid tool batch must be rejected');
      } else {
        assert.equal(result.status, 502, 'malformed completed tool must not become an empty input');
        assert.match(JSON.parse(result.text).error.message, /tool arguments/i);
      }
      assert.doesNotMatch(result.text, /fixture-secret/, 'protocol error must not echo tool inputs');
    }

    // A valid logical call retains its input regardless of streaming fragmentation
    // or ordering, including compatible backends with object-valued arguments.
    const valid = [tool(0, '{"query":"石桥"}'), tool(1, {}), tool(2, '')];
    reply = response(valid, 'tool_calls', [
      [tool(1, {}), tool(0, '{"query":"石')],
      [{index: 0, function: {arguments:'桥"}'}}, tool(2, '')],
    ]);
    const ok = await request();
    assert.equal(ok.status, 200);
    if (stream) {
      const events = eventsOf(ok.text);
      const starts = events.filter(e => e.content_block?.type === 'tool_use');
      assert.deepEqual(starts.map(e => e.content_block.id), ['call_0', 'call_1', 'call_2']);
      const args = starts.map(start => {
        const wire = events.filter(e => e.index === start.index && e.delta?.type === 'input_json_delta')
          .map(e => e.delta.partial_json).join('');
        return wire ? JSON.parse(wire) : start.content_block.input;
      });
      assert.deepEqual(args, [{query:'石桥'}, {}, {}]);
      assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'tool_use');
      assert.equal(events.at(-1).type, 'message_stop');
    } else {
      const result = JSON.parse(ok.text);
      assert.deepEqual(result.content.map(e => [e.id, e.input]), [['call_0',{query:'石桥'}], ['call_1',{}], ['call_2',{}]]);
      assert.equal(result.stop_reason, 'tool_use');
    }
  });
}

for (const transport of ['json', 'sse', 'json-in-stream']) {
  test(`MLX ${transport}: embedded upstream errors preserve valid status, type and message`, {timeout: 12000}, async (t) => {
    const mlx = await import(mlxModuleUrl);
    const stream = transport !== 'json';
    let reply;
    let mime;
    let httpStatus = 200;
    let holdOpen = false;
    let released = false;
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(httpStatus, {'content-type': mime, 'retry-after': '27'});
        // Exercise the actual payload classifier even when the first chunk is
        // only whitespace and the response disagrees with the requested mode.
        res.write(' \n');
        if (holdOpen) {
          res.once('close', () => { released = !res.writableFinished; });
          res.write(reply); // deliberately never end
        } else setTimeout(() => res.end(reply), 15);
      });
    });
    const upstreamPort = await startServer(upstream);
    const adapter = mlx.createMlxAdapterServer(mlx.resolveMlxConfig(['node', 'proxy'], {
      MLX_UPSTREAM_HOST: '127.0.0.1', MLX_UPSTREAM_PORT: String(upstreamPort),
      MLX_MODEL: 'qwen3.8-27b', MLX_HEARTBEAT_INTERVAL_MS: '50',
    }));
    const port = await startServer(adapter);
    t.after(async () => { await closeServer(adapter); await closeServer(upstream); });

    const eventsOf = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const request = () => sendHttp({port, body: {
      model: 'qwen3.8-27b', stream, messages: [{role: 'user', content: 'fixture'}],
    }});
    for (const [packet, status, type, detail] of [
      [{error:{code:1000,status:429,message:'queue full'}}, 429, 'rate_limit_error', /queue full/],
      [{error:{code:'rate_limit_exceeded',status:'429',message:'retry later'}}, 429, 'rate_limit_error', /retry later/],
      [{error:{code:'forbidden',status:403,type:'explicit_permission',message:'model forbidden'}}, 403, 'explicit_permission', /model forbidden/],
      [{error:'temporarily unavailable',status:503}, 503, 'api_error', /temporarily unavailable/],
      [{error:{code:'unknown',private_field:'private-fixture'}}, 502, 'api_error', /without a message/],
    ]) {
      mime = transport === 'sse' ? 'text/event-stream'
        : transport === 'json-in-stream' && status === 429 ? 'text/plain' : 'application/json; charset=utf-8';
      reply = transport === 'sse'
        ? 'data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n'
        : JSON.stringify(packet);
      // Explicit HTTP error status remains possible before response headers are
      // committed. Streaming callers have already received heartbeat headers.
      const result = await request();
      assert.equal(result.status, stream ? 200 : status);
      const events = stream ? eventsOf(result.text) : [];
      const payload = stream ? events.at(-1) : JSON.parse(result.text);
      assert.equal(payload.type, 'error');
      assert.equal(payload.error.type, type);
      assert.match(payload.error.message, detail);
      assert.doesNotMatch(result.text, /private-fixture/);
      if (!stream) assert.equal(result.headers['retry-after'], '27');
      else {
        assert.equal(events.filter(e => e.type === 'error').length, 1);
        assert.ok(!events.some(e => e.type === 'message_stop' || e.type === 'message_delta'));
        if (transport === 'json-in-stream') assert.ok(!events.some(e => e.type === 'message_start'));
      }
    }
    // An actual HTTP failure takes precedence over any embedded logical
    // status and must retain the existing transport error semantics.
    httpStatus = 503;
    mime = 'application/json';
    reply = JSON.stringify({error:{status:429,message:'backend unavailable'}});
    const httpError = await request();
    assert.equal(httpError.status, stream ? 200 : 503);
    const actual = stream ? eventsOf(httpError.text).at(-1) : JSON.parse(httpError.text);
    assert.equal(actual.error.type, 'api_error');
    assert.match(actual.error.message, /HTTP 503: backend unavailable/);
    if (!stream) assert.equal(httpError.headers['retry-after'], '27');
    httpStatus = 200;

    if (stream) {
      // Compatible native backends sometimes label valid event data as JSON.
      // Conversely an ordinary JSON success body is not a valid streamed answer.
      mime = 'application/json';
      reply = 'data: {"choices":[{"delta":{"content":"still streaming"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      const valid = eventsOf((await request()).text);
      assert.deepEqual(valid.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['still streaming']);
      assert.equal(valid.at(-1).type, 'message_stop');
      reply = JSON.stringify({choices:[{message:{content:'not an event'}}]});
      const wrongProtocol = eventsOf((await request()).text);
      assert.equal(wrongProtocol.at(-1).type, 'error');
      assert.ok(!wrongProtocol.some(e => e.type === 'message_start' || e.type === 'message_stop'));
    }
    if (transport === 'json-in-stream') {
      // A backend can keep a huge non-SSE diagnostic open indefinitely. The
      // bounded fallback must terminate the client and release that socket.
      holdOpen = true;
      reply = '{"error":{"message":"' + 'x'.repeat(1024 * 1024);
      const oversized = eventsOf((await request()).text);
      assert.equal(oversized.at(-1).type, 'error');
      assert.match(oversized.at(-1).error.message, /oversized non-SSE response/);
      assert.ok(!oversized.some(e => e.type === 'message_start'));
      const limit = Date.now() + 2000;
      while (!released && Date.now() < limit) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(released, true, 'oversized diagnostic must release its upstream');
    }
  });
}
