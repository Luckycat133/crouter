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

test('proxy-lifecycle: pipeUpstreamResponse preserves non-adapter listeners on upstream and client streams', () => {
  const {PassThrough} = require('node:stream');
  const upRes = new PassThrough({autoDestroy: false});
  const clientRes = new PassThrough({autoDestroy: false});
  clientRes.writeHead = () => clientRes;

  let externalUpCloseCalls = 0;
  let externalClientCloseCalls = 0;
  let cancelCalls = 0;
  const externalUpClose = () => { externalUpCloseCalls += 1; };
  const externalClientClose = () => { externalClientCloseCalls += 1; };
  upRes.on('close', externalUpClose);
  clientRes.on('close', externalClientClose);

  const scope = proxyCommon.createRequestScope(new EventEmitter(), clientRes);
  const origCancel = scope.cancel;
  scope.cancel = () => { cancelCalls += 1; origCancel(); };

  proxyCommon.pipeUpstreamResponse(upRes, clientRes, scope);
  upRes.end('ok');

  assert.ok(upRes.listeners('close').includes(externalUpClose));
  assert.ok(clientRes.listeners('close').includes(externalClientClose));
  assert.equal(cancelCalls, 0);

  upRes.emit('close');
  clientRes.emit('close');
  assert.equal(externalUpCloseCalls, 1);
  assert.equal(externalClientCloseCalls, 1);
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
  assert.equal(migrationArchive.own({a: 1}, '__proto__'), false);
  assert.equal(migrationArchive.own({a: 1}, 'constructor'), false);
  assert.equal(migrationArchive.own({a: 1}, 'prototype'), false);
  assert.equal(migrationArchive.own({a: 1}, 'a'), true);
  assert.equal(migrationArchive.own(Object.assign(Object.create(null), {__proto__: 'x'}), '__proto__'), false);
  assert.equal(migrationArchive.own(Object.assign(Object.create(null), {constructor: 'x'}), 'constructor'), false);
  assert.equal(migrationArchive.own(Object.assign(Object.create(null), {prototype: 'x'}), 'prototype'), false);
});

test('proxy-sse & proxy-common: split UTF-8 CJK SSE chunks and bounded body 413 guard', async () => {
  const events = [];
  const errors = [];
  const parser = proxyCommon.createSseDataParser(
    (pkt) => events.push(pkt),
    (err, raw) => errors.push([err.message, raw]),
  );
  const cjk = Buffer.from('你好世界', 'utf8');
  parser.push('data: {"t":"');
  for (let i = 0; i < cjk.length; i += 1) {
    parser.push(cjk.subarray(i, i + 1));
  }
  parser.push('"}\n\n');
  parser.flush();
  assert.deepEqual(errors, []);
  assert.deepEqual(events, [{t: '你好世界'}]);

  const { PassThrough } = require('node:stream');
  const stream = new PassThrough();
  const pending = proxyCommon.readBoundedBody(stream, { maxBytes: 8 });
  stream.write(Buffer.from('123456789'));
  await assert.rejects(pending, (err) => err && err.code === 'ERR_BODY_TOO_LARGE' && err.statusCode === 413);
  assert.equal(stream.listenerCount('data'), 0);
  assert.equal(stream.listenerCount('end'), 0);
  assert.equal(stream.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('close'), 0);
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

