#!/bin/sh
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node)}
TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-mlx-media)
UPSTREAM_PID=
PROXY_PID=
cleanup() {
  [ -z "$PROXY_PID" ] || kill "$PROXY_PID" 2>/dev/null || true
  [ -z "$UPSTREAM_PID" ] || kill "$UPSTREAM_PID" 2>/dev/null || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

CAPTURE_PATH="$TMP_DIR/request.json" READY_PATH="$TMP_DIR/upstream.port" "$NODE_BIN" - <<'NODE' &
const fs = require('fs');
const http = require('http');
const mock = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const raw = Buffer.concat(chunks);
    fs.writeFileSync(process.env.CAPTURE_PATH, raw);
    const input = JSON.parse(raw).messages[0]?.content;
    if (input === 'corrupt stream' || input === 'corrupt tail') {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      const text = value => 'data: ' + JSON.stringify({choices:[{delta:{content:value}}]}) + '\n\n';
      response.write(text('first'));
      const bad = 'data: {"choices":';
      response.end(input === 'corrupt tail' ? bad : bad + '\n\n' + text('later') + 'data: [DONE]\n\n');
      return;
    }
    if (input === 'unfinished stream') {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      const delta = {tool_calls:[{index:0, id:'call_1', function:{name:'lookup',arguments:'{"key":'}}]};
      // Both HTTP and JSON framing are valid; model generation never finished.
      response.end('data: ' + JSON.stringify({choices:[{delta}]}) + '\n\n');
      return;
    }
    if (input === 'done before transport') {
      response.once('close', () => {
        if (!response.writableFinished) fs.writeFileSync(process.env.CAPTURE_PATH + '.released', 'closed');
      });
      response.writeHead(200, {'content-type':'text/event-stream'});
      response.write('data: {"choices":[{"delta":{"content":"complete"}}]}\n\ndata: [DONE]\n\n');
      // Invalid data after the sentinel must not invalidate a completed message.
      response.write('data: {invalid}\n\n');
      return; // deliberately keep the HTTP response open
    }
    if (input === 'complete tail') {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      const data = obj => 'data: ' + JSON.stringify(obj);
      // Compatible backends can batch standalone packets, or omit the final blank line.
      response.end(data({choices:[{delta:{content:'one'}}]}) + '\n' +
        data({choices:[{delta:{content:'two'},finish_reason:'length'}]}) + '\n\n' +
        data({choices:[],usage:{completion_tokens:4}}));
      return;
    }
    if (input === 'split CRLF') {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.write('data: {"choices":\r');
      // End a transport chunk between CR and LF in a multiline event.
      setTimeout(() => response.end('\ndata: [{"delta":{"content":"石桥"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'), 30);
      return;
    }
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({id:'mock', choices:[{message:{content:'ok'}, finish_reason:'stop'}], usage:input === 'no metrics' ? null : {prompt_tokens:10,completion_tokens:1}}));
  });
});
mock.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.READY_PATH, String(mock.address().port)));
NODE
UPSTREAM_PID=$!

# The proxy's own /health does not probe its upstream. Wait for the mock's real
# listen callback; under load the proxy can otherwise win startup and return 502.
_try=0
while [ "$_try" -lt 50 ]; do
  [ ! -s "$TMP_DIR/upstream.port" ] || break
  kill -0 "$UPSTREAM_PID" 2>/dev/null || break
  sleep 0.1
  _try=$((_try + 1))
done
[ -s "$TMP_DIR/upstream.port" ] || { printf 'FAIL  mock MLX upstream did not listen\n' >&2; exit 1; }
UPSTREAM_PORT=$(cat "$TMP_DIR/upstream.port")
# Do not contend with another test's fixed port. The CLI accepts concrete ports.
PROXY_PORT=$("$NODE_BIN" -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port); s.close();});')

# Retired Songe adapter flags must not override the independent MLX route.
OLLAMA_SONGE_ADAPTER=1 OLLAMA_SONGE_HUIHUI_MODEL=songe/retired-huihui-fixture \
  OLLAMA_SONGE_HAUHAU_MODEL=songe/retired-hauhau-fixture \
  MLX_PROXY_PORT="$PROXY_PORT" MLX_UPSTREAM_HOST=127.0.0.1 MLX_UPSTREAM_PORT="$UPSTREAM_PORT" \
  MLX_MODEL=qwen3.8-27b "$NODE_BIN" "$ROOT_DIR/lib/anthropic-openai-proxy.mjs" >"$TMP_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

ready=0
for _try in 1 2 3 4 5 6 7 8 9 10; do
  if kill -0 "$PROXY_PID" 2>/dev/null &&
      curl -fsS "http://127.0.0.1:$PROXY_PORT/health" >"$TMP_DIR/health.json" 2>/dev/null &&
      grep -Fq "\"upstream\":\"127.0.0.1:$UPSTREAM_PORT\"" "$TMP_DIR/health.json"; then
    ready=1
    break
  fi
  sleep 0.1
done
[ "$ready" = 1 ] || { printf 'FAIL  MLX proxy did not listen on fixture endpoint\n' >&2; cat "$TMP_DIR/proxy.log" >&2; exit 1; }

curl -fsS -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
  -H 'content-type: application/json' \
  --data-binary '{"model":"qwen3.8-27b","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"inspect"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"aW1hZ2U="}},{"type":"video","source":{"type":"url","url":"file:///tmp/sample.mp4"}}]},{"role":"assistant","content":[{"type":"tool_use","id":"read_1","name":"Read","input":{"file_path":"/tmp/tool.png"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"read_1","content":[{"type":"text","text":"Image dimensions: 10x10"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"dG9vbC1pbWFnZQ=="}}]}]}]}' \
  >"$TMP_DIR/response.json"

CAPTURE_PATH="$TMP_DIR/request.json" "$NODE_BIN" - <<'NODE'
const assert = require('assert');
const fs = require('fs');
const body = JSON.parse(fs.readFileSync(process.env.CAPTURE_PATH, 'utf8'));
assert.strictEqual(body.model, 'qwen3.8-27b');
assert.strictEqual(body.max_tokens, Number(process.env.MLX_MAX_OUTPUT_TOKENS || 32));
if (process.env.MLX_TOP_K !== undefined) assert.strictEqual(body.top_k, Number(process.env.MLX_TOP_K));
if (process.env.MLX_MIN_P !== undefined) assert.strictEqual(body.min_p, Number(process.env.MLX_MIN_P));
if (process.env.MLX_REASONING_EFFORT !== undefined) {
  assert.strictEqual(body.reasoning_effort, process.env.MLX_REASONING_EFFORT);
  assert.strictEqual(body.chat_template_kwargs.reasoning_effort, process.env.MLX_REASONING_EFFORT);
}
const content = body.messages[0].content;
assert.deepStrictEqual(content[0], {type:'text', text:'inspect'});
assert.deepStrictEqual(content[1], {type:'image_url', image_url:{url:'data:image/png;base64,aW1hZ2U='}});
assert.deepStrictEqual(content[2], {type:'video_url', video_url:{url:'file:///tmp/sample.mp4'}});
assert.strictEqual(body.messages[1].tool_calls[0].function.name, 'Read');
assert.deepStrictEqual(body.messages[2], {role:'tool', tool_call_id:'read_1', content:'Image dimensions: 10x10'});
assert.deepStrictEqual(body.messages[3], {role:'user', content:[{type:'image_url', image_url:{url:'data:image/jpeg;base64,dG9vbC1pbWFnZQ=='}}]});
NODE

printf 'ok    MLX adapter preserves Anthropic image and video media\n'

# A compatible backend can return text even when usage instrumentation is unavailable.
curl -fsS -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
  -H 'content-type: application/json' \
  --data-binary '{"model":"qwen3.8-27b","max_tokens":32,"messages":[{"role":"user","content":"no metrics"}]}' \
  >"$TMP_DIR/no-metrics.json"
"$NODE_BIN" - "$TMP_DIR/no-metrics.json" <<'NODE'
const assert = require('node:assert/strict');
const result = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(result.content, [{type:'text', text:'ok'}]);
assert.equal(result.stop_reason, 'end_turn');
assert.deepEqual(result.usage, {
  input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
});
NODE
printf 'ok    MLX adapter preserves answers without usage metrics\n'

curl -fsS --max-time 5 -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
  -H 'content-type: application/json' \
  --data-binary '{"model":"qwen3.8-27b","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"split CRLF"}]}' \
  >"$TMP_DIR/chunked.sse"
"$NODE_BIN" - "$TMP_DIR/chunked.sse" <<'NODE'
const assert = require('node:assert/strict');
const lines = require('node:fs').readFileSync(process.argv[2], 'utf8').split('\n');
const events = lines.filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
assert.deepEqual(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['石桥']);
assert.equal(events.at(-1).type, 'message_stop');
NODE
printf 'ok    MLX streaming preserves multiline events across CRLF chunk splits\n'

# Missing middle or trailing packets cannot be reported as a complete message.
for fixture in 'corrupt stream' 'corrupt tail'; do
  curl -fsS --max-time 5 -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
    -H 'content-type: application/json' \
    --data-binary "{\"model\":\"qwen3.8-27b\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"$fixture\"}]}" \
    >"$TMP_DIR/incomplete.sse"
  "$NODE_BIN" - "$TMP_DIR/incomplete.sse" <<'NODE'
const assert = require('node:assert/strict');
const lines = require('node:fs').readFileSync(process.argv[2], 'utf8').split('\n');
const events = lines.filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
assert.equal(events.at(-1).type, 'error', 'bad packet must end in an SSE error, not success');
assert.equal(events.at(-1).error.type, 'api_error');
assert.deepEqual(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['first']);
assert.equal(events.filter(e => e.type === 'error').length, 1);
assert.equal(events.some(e => e.type === 'message_stop' || e.type === 'message_delta'), false);
NODE
done
printf 'ok    MLX streaming fails closed on a malformed middle or trailing data frame\n'

curl -fsS --max-time 5 -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
  -H 'content-type: application/json' \
  --data-binary '{"model":"qwen3.8-27b","stream":true,"messages":[{"role":"user","content":"complete tail"}]}' \
  >"$TMP_DIR/complete.sse"
"$NODE_BIN" - "$TMP_DIR/complete.sse" <<'NODE'
const assert = require('node:assert/strict');
const lines = require('node:fs').readFileSync(process.argv[2], 'utf8').split('\n');
const events = lines.filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
assert.deepEqual(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['one','two']);
const summary = events.find(e => e.type === 'message_delta');
assert.equal(summary.delta.stop_reason, 'max_tokens');
assert.equal(summary.usage.output_tokens, 4);
assert.equal(events.at(-1).type, 'message_stop');
NODE
printf 'ok    MLX valid batched content and trailing usage still complete normally\n'

for fixture in 'unfinished stream' 'done before transport'; do
  curl -fsS --max-time 5 -X POST "http://127.0.0.1:$PROXY_PORT/v1/messages" \
    -H 'content-type: application/json' \
    --data-binary "{\"model\":\"qwen3.8-27b\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"$fixture\"}]}" \
    >"$TMP_DIR/terminal.sse"
  "$NODE_BIN" - "$fixture" "$TMP_DIR/terminal.sse" <<'NODE'
const assert = require('node:assert/strict');
const lines = require('node:fs').readFileSync(process.argv[3], 'utf8').split('\n');
const events = lines.filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
if (process.argv[2] === 'unfinished stream') {
  assert.equal(events.at(-1).type, 'error', 'HTTP EOF is not a model completion');
  assert.equal(events.filter(e => e.type === 'error').length, 1);
  assert.equal(events.some(e => e.type === 'message_stop' || e.type === 'message_delta' || e.content_block?.type === 'tool_use'), false);
} else {
  assert.equal(events.at(-1).type, 'message_stop');
  assert.equal(events.filter(e => e.type === 'message_stop').length, 1);
  assert.deepEqual(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['complete']);
  assert.equal(events.some(e => e.type === 'error'), false);
}
NODE
done
# The mock never calls end(): its server-side close proves the adapter released it.
for _try in 1 2 3 4 5 6 7 8 9 10; do
  [ ! -s "$TMP_DIR/request.json.released" ] || break
  sleep 0.1
done
[ -s "$TMP_DIR/request.json.released" ]
printf 'ok    MLX streaming distinguishes end of generation from end of transport\n'
