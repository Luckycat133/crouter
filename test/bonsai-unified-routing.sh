#!/bin/sh
# Actual crouter-all CLI and gateway; all upstreams are isolated loopback fixtures.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node)}
TEST_SHELL=${TEST_SHELL:-sh}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM
mkdir -p "$TMP/bin" "$TMP/lib" "$TMP/providers" "$TMP/home" "$TMP/state/crouter"
cp "$ROOT_DIR/bin/crouter" "$ROOT_DIR/bin/gateway" "$TMP/bin/"
cp "$ROOT_DIR/lib/"*.sh "$ROOT_DIR/lib/"*.js "$TMP/lib/"
cp "$ROOT_DIR/providers/bonsai.sh" "$TMP/providers/"
printf 'test\n' > "$TMP/VERSION"
cat > "$TMP/claude" <<'MOCK'
#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
exec ./node-fixture ./client.js
MOCK
ln -s "$NODE_BIN" "$TMP/node-fixture"
chmod +x "$TMP/claude"
cat > "$TMP/client.js" <<'JS'
const assert = require('node:assert/strict');
const {existsSync} = require('node:fs');
const {request} = require('node:http');
const {join} = require('node:path');
function sendWithExpect(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, {method: 'POST', headers: {...headers, expect: '100-continue'}}, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve({status: res.statusCode, body: JSON.parse(data)}); }
        catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
(async () => {
  const api = process.env.ANTHROPIC_BASE_URL;
  const headers = {authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN, 'content-type': 'application/json'};
  const {data} = await (await fetch(api + '/v1/models', {headers})).json();
  const model = 'ternary-bonsai-2.5-27b';
  assert.deepEqual(data.map(row => row.id), ['bonsai/' + model]);
  const body = JSON.stringify({model: 'bonsai/' + model, max_tokens: 1, messages: [{role: 'user', content: 'fixture'}]});
  let dispatched;
  if (existsSync(join(__dirname, 'expect-check'))) {
    dispatched = await sendWithExpect(api + '/v1/messages', headers, body);
  } else {
    const response = await fetch(api + '/v1/messages', {method: 'POST', headers, body});
    dispatched = {status: response.status, body: await response.json()};
  }
  process.stdout.write(JSON.stringify({defaultModel: process.env.ANTHROPIC_MODEL, dispatch: {[model]: dispatched}}) + '\n');
})().catch(error => {console.error(error); process.exitCode = 1;});
JS
export TMP NODE_BIN TEST_SHELL
"$NODE_BIN" - <<'JS'
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const root = process.env.TMP;
const provider = path.join(root, 'providers/bonsai.sh');
const original = fs.readFileSync(provider, 'utf8');
const modernId = 'ternary-bonsai-2.5-27b';
const log = [];
let modernStatus = 200;
function fixture(label) {
  return http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const {model} = JSON.parse(body);
      log.push({label, model, path: req.url, auth: req.headers.authorization || ''});
      const status = label === 'modern' ? modernStatus : 200;
      res.writeHead(status, {'content-type': 'application/json'});
      res.end(JSON.stringify({label, model, path: req.url}));
    });
  });
}
async function listen(server, port) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function cli(...args) {
  const denyLookup = args[0] === 'fixture_no_owner';
  if (denyLookup) args.shift();
  const child = spawn(process.env.TEST_SHELL, [path.join(root, 'bin/crouter'), 'all', ...args], {
    cwd: root, env: {PATH: (denyLookup ? path.join(root, 'unavailable') + ':' : '') + process.env.PATH, HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'),
      NODE_BIN: process.env.NODE_BIN, CLAUDE_BIN: path.join(root, 'claude'), USER: 'crouter-fixture',
      CROUTER_GATEWAY_PORT: '0', CROUTER_PROVIDER_ASSETS: '0', CROUTER_ALLOW_UNSAFE_HOOKS: '1', TMPDIR: root, BONSAI_FIXTURE_TOKEN: 'fake-override-token'}
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => {stdout += chunk;});
  child.stderr.on('data', chunk => {stderr += chunk;});
  const timer = setTimeout(() => child.kill(), 20000);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  assert.equal(code, 0, signal || stderr);
  return args.length ? stdout : JSON.parse(stdout.trim().split('\n').at(-1));
}
async function main() {
  const modern = fixture('modern'), override = fixture('overridden');
  try {
    await listen(modern, 11439);
    const overrideUrl = 'http://127.0.0.1:' + await listen(override, 0);
    const check = await cli('--check');
    assert.match(check, /127\.0\.0\.1:11439/);
    assert.equal(log.length, 0, 'all --check must not call any upstream');
    const use = await cli();
    assert.equal(use.defaultModel, 'bonsai/' + modernId);
    assert.deepEqual(use.dispatch[modernId], {status: 200, body: {label: 'modern', model: modernId, path: '/v1/messages'}});
    console.log('ok    crouter all advertises Bonsai 2.5 and dispatches to 11439');

    const noLookup = path.join(root, 'unavailable');
    fs.mkdirSync(noLookup);
    fs.writeFileSync(path.join(noLookup, 'lsof'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
    const observed = log.length;
    let continueCount = 0;
    const countPrematureHeaders = (_, res) => {
      continueCount++;
      res.writeHead(400).end();
    };
    const expectFile = path.join(root, 'expect-check');
    fs.writeFileSync(expectFile, '');
    modern.on('checkContinue', countPrematureHeaders);
    const unverified = await cli('fixture_no_owner');
    modern.removeListener('checkContinue', countPrematureHeaders);
    fs.unlinkSync(expectFile);
    assert.equal(continueCount, 0, 'ownership gate must precede eager HTTP headers');
    assert.equal(unverified.dispatch[modernId].status, 502);
    assert(!log.slice(observed).some(event => event.label === 'modern'));
    console.log('ok    unified 2.5 sends no HTTP request where local peer ownership cannot be proved');

    modernStatus = 503;
    const failed = await cli();
    assert.equal(failed.dispatch[modernId].status, 503);
    modernStatus = 200;
    console.log('ok    unavailable 2.5 preserves upstream 503 status');

    for (const setting of ['BASE_URL', 'API_URL', 'DEFAULT_URL']) {
      const auth = setting === 'DEFAULT_URL' ? '\nDEFAULT_TOKEN_ENV=BONSAI_FIXTURE_TOKEN' : '';
      fs.writeFileSync(provider, original + '\n' + setting + '="' + overrideUrl + '/' + setting.toLowerCase() + '"' + auth + '\n');
      const use = await cli();
      assert.equal(use.dispatch[modernId].body.label, 'overridden');
      assert.equal(use.dispatch[modernId].body.path, '/' + setting.toLowerCase() + '/v1/messages');
    }
    const defaultCalls = log.filter(row => row.path.startsWith('/default_url/'));
    assert.equal(defaultCalls.length, 1);
    assert(defaultCalls.every(row => row.auth === 'Bearer fake-override-token'));
    console.log('ok    explicit BASE_URL, API_URL and authenticated DEFAULT_URL keep their bindings');
  } finally {
    for (const server of [modern, override]) {
      server.close();
      server.closeAllConnections?.();
    }
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
JS
