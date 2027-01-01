'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-omlx-test-'));
const defaultModel = 'DeepSeek-V4.1-Flash-1214';
const altModel = 'Qwen3.5-35B-MLX';
const calls = [];
let server;
let healthMode = 'healthy';
let loadingRemaining = 0;
let healthResponseAt = 0;
let healthDelayMs = 0;

function run(args, extra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.TEST_SHELL || 'sh', [path.join(root, 'bin/crouter'), ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_STATE_HOME: path.join(home, 'state'),
        XDG_CACHE_HOME: path.join(home, 'cache'),
        NODE_BIN: process.execPath,
        CLAUDE_BIN: path.join(home, 'claude'),
        OMLX_URL: `http://127.0.0.1:${server.address().port}`,
        OMLX_METRICS: '0',
        ...extra,
      },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', x => stdout += x);
    child.stderr.on('data', x => stderr += x);
    const timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('oMLX CLI timed out')); }, 15000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timeout); resolve({code, stdout, stderr}); });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

(async () => {
  fs.writeFileSync(path.join(home, 'claude'), `#!${process.execPath}\n` + String.raw`
const http = require('node:http');
const clientStartedAt = Date.now();
const body = {
  model: process.env.ANTHROPIC_MODEL || 'DeepSeek-V4.1-Flash-1214',
  max_tokens: 64,
  stream: false,
  system: 'System rules',
  messages: [{role: 'user', content: 'Tool test'}],
  tools: [{name: 'inspect_state', description: 'Read state', input_schema: {type: 'object', properties: {key: {type: 'string'}}, required: ['key']}}],
};
const req = http.request(new URL('/v1/messages', process.env.ANTHROPIC_BASE_URL), {
  method: 'POST',
  headers: {'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_AUTH_TOKEN || ''},
}, res => {
  let s = '';
  res.on('data', x => s += x);
  res.on('end', () => {
    console.log(JSON.stringify({
      status: res.statusCode,
      response: JSON.parse(s),
      base: process.env.ANTHROPIC_BASE_URL,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      apiKey: process.env.ANTHROPIC_API_KEY,
      context: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,
      clientStartedAt,
    }));
  });
});
req.on('error', e => { console.error(e.message); process.exitCode = 1; });
req.end(JSON.stringify(body));
`, {mode: 0o700});

  server = http.createServer((req, res) => {
    let text = '';
    req.on('data', x => text += x);
    req.on('end', () => {
      calls.push({path: req.url, method: req.method, body: text ? JSON.parse(text) : null});
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/health') {
        const respond = () => {
          healthResponseAt = Date.now();
          if (healthMode === 'invalid') {
            res.statusCode = 200;
            res.end(JSON.stringify({ok: true}));
            return;
          }
          if (loadingRemaining > 0) {
            loadingRemaining -= 1;
            res.statusCode = 503;
            res.end(JSON.stringify({status: 'loading', default_model: defaultModel, engine_pool: {model_count: 1, loaded_count: 0}, mcp: null, pid: process.pid}));
            return;
          }
          res.statusCode = 200;
          res.end(JSON.stringify({status: 'healthy', default_model: defaultModel, engine_pool: {model_count: 2, loaded_count: 1}, mcp: null, pid: process.pid}));
        };
        if (healthDelayMs > 0) setTimeout(respond, healthDelayMs);
        else respond();
      } else if (req.url === '/v1/models') {
        res.end(JSON.stringify({
          object: 'list',
          data: [
            {id: defaultModel, object: 'model', model_type: 'vlm', max_model_len: 1048576},
            {id: altModel, object: 'model', model_type: 'llm', max_model_len: 262144},
          ],
        }));
      } else if (req.url === '/v1/messages') {
        const body = calls.at(-1).body;
        res.end(JSON.stringify({
          id: 'msg_test_1',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{type: 'tool_use', id: 'toolu_1', name: 'inspect_state', input: {key: 'progress'}}],
          stop_reason: 'tool_use',
          usage: {input_tokens: 12, output_tokens: 9},
        }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // 1. --plan must be side-effect-free and resolve aliases.
  const plan = await run(['omlx', '--plan']);
  assert.equal(plan.code, 0, plan.stderr);
  const p = JSON.parse(plan.stdout);
  assert.equal(p.model, defaultModel);
  assert.equal(p.contextTokens, 1048576);
  assert.equal(p.source.provider, 'omlx');
  assert.equal(p.source.origin, `http://127.0.0.1:${port}`);
  assert.equal(calls.length, 0, 'preview must not contact oMLX');

  for (const alias of ['deepseek-v4.1-flash', 'deepseek-v41', 'dsv41']) {
    const aliasPlan = await run(['omlx', '--model', alias, '--plan']);
    assert.equal(aliasPlan.code, 0, aliasPlan.stderr);
    assert.equal(JSON.parse(aliasPlan.stdout).model, defaultModel);
  }
  assert.equal(calls.length, 0);

  // 2. Reject remote or credential-bearing OMLX_URL in planning.
  for (const bad of ['https://example.invalid', 'http://user:pass@127.0.0.1:8000', 'http://127.0.0.1:8000/v1']) {
    const rejected = await run(['omlx', '--plan'], {OMLX_URL: bad});
    assert.notEqual(rejected.code, 0, `expected failure for ${bad}`);
    assert.match(rejected.stderr, /OMLX_URL must be/);
  }
  assert.equal(calls.length, 0);

  // 3. Synchronous print launch talks directly to native /v1/messages (no proxy hop).
  const launched = await run(['omlx', '--once', '-p', 'test'], {OMLX_URL: `http://127.0.0.1:${port}/`});
  assert.equal(launched.code, 0, launched.stderr);
  const out = JSON.parse(launched.stdout);
  assert.equal(out.status, 200);
  assert.equal(out.base, `http://127.0.0.1:${port}`, 'print mode uses native oMLX directly');
  assert.equal(out.token, 'omlx');
  assert.equal(out.apiKey, '');
  assert.equal(out.context, '1048576');
  assert.equal(out.response.model, defaultModel);
  assert.equal(out.response.content[0].type, 'tool_use');
  assert.equal(out.response.content[0].name, 'inspect_state');

  // 4. Non-default model uses max_model_len from /v1/models.
  const altLaunch = await run(['omlx', '--once', '--model', altModel, '-p', 'test']);
  assert.equal(altLaunch.code, 0, altLaunch.stderr);
  const altOut = JSON.parse(altLaunch.stdout);
  assert.equal(altOut.response.model, altModel);
  assert.equal(altOut.context, '262144');

  // 5. Interactive launch opens Claude immediately while waiting through 503 loading -> 200 healthy.
  loadingRemaining = 2;
  healthDelayMs = 200;
  const interactive = await run(['omlx', '--once']);
  healthDelayMs = 0;
  loadingRemaining = 0;
  assert.equal(interactive.code, 0, interactive.stderr);
  assert.match(interactive.stdout, /opening Claude/);
  const early = JSON.parse(interactive.stdout.trim().split('\n').at(-1));
  assert.equal(early.status, 200);
  assert.equal(early.response.model, defaultModel);
  assert.ok(early.clientStartedAt < healthResponseAt, 'interactive Claude opens before oMLX preload finishes');

  // 6. Missing model fails before invoking Claude.
  const missing = await run(['omlx', '--once', '--model', 'not-installed-model', '-p', 'test']);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /not exposed by oMLX/);

  // 7. Non-oMLX server on target port is rejected.
  healthMode = 'invalid';
  const foreign = await run(['omlx', '--once', '-p', 'test']);
  healthMode = 'healthy';
  assert.notEqual(foreign.code, 0);
  assert.match(foreign.stderr, /not a running oMLX server/);

  // 8. Unreachable server without OMLX_START_CMD fails with actionable hint.
  const down = await run(['omlx', '--once', '-p', 'test'], {OMLX_URL: 'http://127.0.0.1:1'});
  assert.notEqual(down.code, 0);
  assert.match(down.stderr, /oMLX is not reachable/);

  // 9. doctor omlx and models omlx --list succeed against loopback stub.
  const doc = await run(['doctor', 'omlx']);
  assert.equal(doc.code, 0, doc.stderr);
  assert.match(doc.stdout, /health:up/);

  const listed = await run(['models', 'omlx', '--list']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /DeepSeek-V4\.1-Flash-1214/);
  assert.match(listed.stdout, /Qwen3\.5-35B-MLX/);

  // 10. Opt-in OMLX_START_CMD spawns owned child and reaps it on exit.
  const ownedPort = await freePort();
  const pidFile = path.join(home, 'owned.pid');
  const stubScript = path.join(home, 'owned-omlx.js');
  fs.writeFileSync(stubScript, `
const fs = require('node:fs');
const http = require('node:http');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const s = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/health') res.end(JSON.stringify({status: 'healthy', default_model: '${defaultModel}', engine_pool: {model_count: 1, loaded_count: 1}, mcp: null, pid: process.pid}));
  else if (req.url === '/v1/models') res.end(JSON.stringify({object: 'list', data: [{id: '${defaultModel}', max_model_len: 1048576}]}));
  else if (req.url === '/v1/messages') res.end(JSON.stringify({id: 'msg_owned', type: 'message', role: 'assistant', model: '${defaultModel}', content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {input_tokens: 1, output_tokens: 1}}));
  else { res.statusCode = 404; res.end('{}'); }
});
s.listen(${ownedPort}, '127.0.0.1');
`);
  const owned = await run(['omlx', '--once', '-p', 'test'], {
    OMLX_URL: `http://127.0.0.1:${ownedPort}`,
    OMLX_START_CMD: `exec "${process.execPath}" "${stubScript}"`,
    OMLX_START_TIMEOUT_S: '10',
  });
  assert.equal(owned.code, 0, owned.stderr);
  assert.equal(JSON.parse(owned.stdout).response.id, 'msg_owned');
  const ownedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(ownedPid > 1);
  let alive = true;
  for (let i = 0; i < 20; i++) {
    try { process.kill(ownedPid, 0); await new Promise(r => setTimeout(r, 50)); }
    catch (err) { if (err.code === 'ESRCH') { alive = false; break; } }
  }
  assert.equal(alive, false, 'session-owned oMLX process must be reaped on exit');

  // 11. Auto-launch from LaunchAgent plist on macOS (if plutil is available):
  // reads ProgramArguments + EnvironmentVariables, strips OMLX_SUPERVISED, and reaps child on exit.
  const hasPlutil = fs.existsSync('/usr/bin/plutil');
  if (hasPlutil) {
    const plistPort = await freePort();
    const plistPidFile = path.join(home, 'plist.pid');
    const plistEnvFile = path.join(home, 'plist.env.json');
    const plistStub = path.join(home, 'plist-omlx.js');
    fs.writeFileSync(plistStub, `
const fs = require('node:fs');
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
fs.writeFileSync(${JSON.stringify(plistPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(plistEnvFile)}, JSON.stringify({
  testEnv: process.env.OMLX_TEST_ENV || null,
  supervised: process.env.OMLX_SUPERVISED || null,
  cwd: process.cwd(),
}));
const s = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/health') res.end(JSON.stringify({status: 'healthy', default_model: '${defaultModel}', engine_pool: {model_count: 1, loaded_count: 1}, mcp: null, pid: process.pid}));
  else if (req.url === '/v1/models') res.end(JSON.stringify({object: 'list', data: [{id: '${defaultModel}', max_model_len: 1048576}]}));
  else if (req.url === '/v1/messages') res.end(JSON.stringify({id: 'msg_plist', type: 'message', role: 'assistant', model: '${defaultModel}', content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {input_tokens: 1, output_tokens: 1}}));
  else { res.statusCode = 404; res.end('{}'); }
});
s.listen(port, '127.0.0.1');
`);
    const launchAgents = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(launchAgents, {recursive: true});
    const plistPath = path.join(launchAgents, 'local.omlx.serve.plist');
    fs.writeFileSync(plistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>EnvironmentVariables</key><dict>
    <key>OMLX_TEST_ENV</key><string>from-plist</string>
    <key>OMLX_SUPERVISED</key><string>launchd</string>
  </dict>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string>
    <string>${plistStub}</string>
    <string>--port</string>
    <string>${plistPort}</string>
  </array>
  <key>WorkingDirectory</key><string>${home}</string>
</dict></plist>
`);
    const plistLaunch = await run(['omlx', '--once', '-p', 'test'], {
      OMLX_URL: `http://127.0.0.1:${plistPort}`,
      OMLX_START_TIMEOUT_S: '10',
    });
    assert.equal(plistLaunch.code, 0, plistLaunch.stderr);
    assert.equal(JSON.parse(plistLaunch.stdout).response.id, 'msg_plist');
    const seenEnv = JSON.parse(fs.readFileSync(plistEnvFile, 'utf8'));
    assert.equal(seenEnv.testEnv, 'from-plist');
    assert.equal(seenEnv.supervised, null, 'OMLX_SUPERVISED must not leak into session-owned child');
    const plistPid = Number(fs.readFileSync(plistPidFile, 'utf8').trim());
    let plistAlive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(plistPid, 0); await new Promise(r => setTimeout(r, 50)); }
      catch (err) { if (err.code === 'ESRCH') { plistAlive = false; break; } }
    }
    assert.equal(plistAlive, false, 'plist-launched oMLX process must be reaped on exit');

    // Port mismatch refuses to launch the plist for a different OMLX_URL.
    const mismatchPort = await freePort();
    const mismatch = await run(['omlx', '--once', '-p', 'test'], {
      OMLX_URL: `http://127.0.0.1:${mismatchPort}`,
    });
    assert.notEqual(mismatch.code, 0);
    assert.match(mismatch.stderr, /targets a different port/);
  }

  // 12. Telemetry log parser, power alignment, deduplication, and summary/CSV export.
  const telDir = path.join(home, 'metrics');
  const telLog = path.join(home, 'sample-omlx.log');
  const day = '2026-12-20';
  const baseEpoch = Math.floor(new Date('2026-12-20T14:32:00').getTime() / 1000);
  fs.mkdirSync(telDir, {recursive: true});
  const sampleLines = [];
  for (let i = -5; i <= 50; i++) {
    sampleLines.push(JSON.stringify({
      schema: 1, ts: baseEpoch + i, timestamp: '2026-12-20T14:32:00.000+08:00',
      system_watts: i < 2 ? 120.0 : 90.0, gpu_watts: i < 2 ? 80.0 : 50.0,
      mem_vr_watts: 30.0, cpu_rail_watts: 8.0, gpu_active_pct: 92.0,
      cpu_temp_c: 78.0, gpu_temp_c: 68.0, swap_used_mb: 0.0, model_memory_gb: 151.7,
    }));
  }
  fs.writeFileSync(path.join(telDir, `samples-${day}.jsonl`), sampleLines.join('\n') + '\n');
  fs.writeFileSync(telLog, [
    '2026-12-20 14:31:57,000 - omlx.scheduler - INFO - Prefix cache restore for req-abc-1: source=paged cached=26049 suffix=3739 blocks=4 lookup=1.307ms reconstruct=15.059ms promote=True',
    '2026-12-20 14:32:02,000 - omlx.patches.mlx_lm_mtp.batch_generator - INFO - MTP path activated for uid=1 (model has mtp_forward, batch=1, primed=29787)',
    '2026-12-20 14:32:43,000 - omlx.patches.mlx_lm_mtp.batch_generator - INFO - MTP[1] finish=stop tokens=776 cycles=167 tok/cycle=4.65 accept=583/674 (86.5%) depth[d1=143/160] copy=25/65 in 7 emits[init=1,draft=608,bonus=71,verify=96] timing[backbone=39999.9ms mtp=864.2ms sample=6.7ms cache=37.2ms]',
    '2026-12-20 14:32:43,005 - omlx.scheduler - INFO - MoE offload: request=req-abc-1 hit_rate=84.4% hits=203625 misses=37779 fetched=710269.4 MB prompt=29788 output=775',
    '2026-12-20 14:32:43,010 - omlx.server - INFO - Anthropic message: model=DeepSeek-V4.1-Flash-1214, 775 tokens in 46.01s (18.9 tok/s)',
  ].join('\n') + '\n');
  const {spawnSync} = require('node:child_process');
  const py = process.env.OMLX_PYTHON || 'python3';
  const ing1 = spawnSync(py, [path.join(root, 'lib/omlx-telemetry.py'), 'ingest', '--log', telLog, '--out-dir', telDir], {encoding: 'utf8'});
  assert.equal(ing1.status, 0, ing1.stderr);
  assert.match(ing1.stdout, /ingested 1 new/);
  const ing2 = spawnSync(py, [path.join(root, 'lib/omlx-telemetry.py'), 'ingest', '--log', telLog, '--out-dir', telDir], {encoding: 'utf8'});
  assert.equal(ing2.status, 0, ing2.stderr);
  assert.match(ing2.stdout, /ingested 0 new/, 'duplicate request IDs must be deduplicated');
  const reqRows = fs.readFileSync(path.join(telDir, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(reqRows.length, 1);
  assert.equal(reqRows[0].prompt_tokens, 29788);
  assert.equal(reqRows[0].cached_tokens, 26049);
  assert.equal(reqRows[0].uncached_prompt_tokens, 3739);
  assert.equal(reqRows[0].mtp_accept_pct, 86.5);
  assert.equal(reqRows[0].tok_per_cycle, 4.65);
  assert.equal(reqRows[0].moe_hit_rate_pct, 84.4);
  assert.ok(reqRows[0].power_samples > 30);
  assert.ok(reqRows[0].prefill_avg_system_watts > 110);
  assert.ok(reqRows[0].decode_avg_system_watts < 95);
  assert.ok(reqRows[0].joules_per_output_token > 0);
  const csvPath = path.join(telDir, 'export.csv');
  const sum = spawnSync(py, [path.join(root, 'lib/omlx-telemetry.py'), 'summary', '--out-dir', telDir, '--csv', csvPath], {encoding: 'utf8'});
  assert.equal(sum.status, 0, sum.stderr);
  assert.match(sum.stdout, /Decode tok\/s/);
  assert.match(sum.stdout, /Power \(W\)/);
  assert.ok(fs.existsSync(csvPath) && fs.readFileSync(csvPath, 'utf8').includes('req-abc-1'));

  console.log('omlx: no-load planning, native messages, preload wait, catalog, validation, telemetry and owned cleanup passed');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => {
  if (server) server.close();
  fs.rmSync(home, {recursive: true, force: true});
});
