'use strict';
// Offline unit and loopback HTTP regressions for decoupled proxy, normalization,
// upstream error status passthrough, and candidate-building primitives.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const proxyCommon = require('../lib/proxy-common.js');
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
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('proxy-common: SSE frame parser handles CRLF, split chunks, [DONE] and trailing frame flush', () => {
  const packets = [];
  const malformed = [];
  const parser = proxyCommon.createSseDataParser(
    (packet) => packets.push(packet),
    (_err, raw) => malformed.push(raw),
  );
  parser.push('event: delta\r\ndata: {"seq":1}\r\n\r\ndata: {"se');
  parser.push('q":2}\n\ndata: {broken-json}\n\ndata: [DONE]\n\n');
  parser.push('data: {"seq":3,"final":true}');
  assert.deepEqual(packets, [{seq: 1}, {seq: 2}]);
  assert.deepEqual(malformed, ['{broken-json}']);
  parser.flush();
  assert.deepEqual(packets, [{seq: 1}, {seq: 2}, {seq: 3, final: true}]);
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

test('anthropic-openai-proxy: pure normalization and non-streaming/streaming upstream error passthrough', async (t) => {
  const mlx = await import(mlxModuleUrl);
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

  const standardConfig = mlx.resolveMlxConfig([
    'node', 'proxy', '--temperature', '0.35', '--top-p', '0.9', '--repetition-penalty', '1.05',
  ], {
    MLX_MODEL: 'qwen3.8-27b',
    MLX_TOP_K: '20',
    MLX_MIN_P: '0.02',
    MLX_REASONING_EFFORT: 'xhigh',
    MLX_MAX_OUTPUT_TOKENS: '4096',
  });
  const normalized = mlx.toOpenAI({
    model: 'qwen3.8-27b',
    stream: true,
    messages: [{role: 'user', content: [{type: 'text', text: 'solve'}]}],
  }, standardConfig);
  assert.equal(normalized.max_tokens, 4096);
  assert.equal(normalized.temperature, 0.35);
  assert.equal(normalized.top_p, 0.9);
  assert.equal(normalized.top_k, 20);
  assert.equal(normalized.min_p, 0.02);
  assert.equal(normalized.repetition_penalty, 1.05);
  assert.equal(normalized.reasoning_effort, 'xhigh');
  assert.deepEqual(normalized.chat_template_kwargs, {enable_thinking: true, reasoning_effort: 'xhigh'});

  assert.deepEqual(mlx.anthropicUsage({
    prompt_tokens: 120,
    completion_tokens: 30,
    prompt_tokens_details: {cached_tokens: 50},
  }), {
    input_tokens: 70,
    output_tokens: 30,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 0,
  });

  let nextReply = {status: 200, headers: {'content-type': 'application/json'}, body: '{}'};
  const upstream = http.createServer((_req, res) => {
    res.writeHead(nextReply.status, nextReply.headers);
    res.end(nextReply.body);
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

  nextReply = {
    status: 404,
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({error: 'model snapshot missing'}),
  };
  const stream404 = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.equal(stream404.status, 200);
  assert.match(stream404.text, /event: error\ndata: /);
  const sseDataLine = stream404.text.split('\n').find((line) => line.startsWith('data: '));
  assert.deepEqual(JSON.parse(sseDataLine.slice(6)), {
    type: 'error',
    error: {type: 'not_found_error', message: 'MLX returned HTTP 404: model snapshot missing'},
  });

  // Trailing SSE frame without a final blank line still flushes content & usage.
  nextReply = {
    status: 200,
    headers: {'content-type': 'text/event-stream'},
    body: 'data: {"choices":[{"delta":{"content":"tail-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":2}}',
  };
  const trailingSse = await sendHttp({
    port: adapterPort,
    body: {model: 'qwen3.8-27b', stream: true, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.match(trailingSse.text, /"text":"tail-ok"/);
  assert.match(trailingSse.text, /"input_tokens":9,"output_tokens":2/);
});

test('ollama-heartbeat-proxy: decoupled normalization and clean SSE error framing without raw JSON leakage', async (t) => {
  const ollama = await import(ollamaModuleUrl);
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

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(404, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: "model 'missing:latest' not found"}));
    });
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
  assert.match(nonCommentBlocks[0], /^event: error\ndata: /);
  const parsedError = JSON.parse(nonCommentBlocks[0].split('\n')[1].slice(6));
  assert.deepEqual(parsedError, {
    type: 'error',
    error: {
      type: 'not_found_error',
      message: "Ollama returned HTTP 404: model 'missing:latest' not found",
    },
  });

  const nonStreamError = await sendHttp({
    port: relayPort,
    body: {model: 'missing:latest', stream: false, messages: [{role: 'user', content: 'ping'}]},
  });
  assert.equal(nonStreamError.status, 404);
  assert.deepEqual(JSON.parse(nonStreamError.text), {error: "model 'missing:latest' not found"});
});
