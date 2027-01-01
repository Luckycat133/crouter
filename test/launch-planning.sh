#!/bin/sh
# Real dispatcher/planner, stub credential/lifecycle boundaries. No live keys.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
REPO="$TMP_DIR/repo with spaces"
mkdir -p "$REPO/bin" "$REPO/lib" "$REPO/providers" "$TMP_DIR/home"
cp "$ROOT_DIR/bin/crouter" "$ROOT_DIR/bin/crouter-models" "$REPO/bin/"
cp "$ROOT_DIR/lib/provider.sh" "$ROOT_DIR/lib/catalog.sh" "$ROOT_DIR/lib/commands.sh" "$ROOT_DIR/lib/unified.sh" \
  "$ROOT_DIR/lib/path-identity.sh" "$ROOT_DIR/lib/config-load.sh" "$REPO/lib/"
cp "$ROOT_DIR/lib/catalog.js" "$ROOT_DIR/lib/catalog-models.js" "$ROOT_DIR/lib/catalog-scope.js" "$ROOT_DIR/lib/catalog-transport.js" "$ROOT_DIR/lib/catalog-cache.js" "$ROOT_DIR/lib/model-state.js" "$ROOT_DIR/lib/account-live-catalog.js" "$ROOT_DIR/lib/state-schema.js" "$ROOT_DIR/lib/state-store.js" "$ROOT_DIR/lib/credential-registry.js" "$ROOT_DIR/lib/state-lock.sh" "$REPO/lib/"
printf 'test\n' > "$REPO/VERSION"
: > "$REPO/lib/key-mgmt.sh"
cat > "$REPO/lib/auth.sh" <<'AUTH'
is_dual_source() { return 1; }
resolve_auth() { printf 'auth\n' >> "$SPY"; AUTH_TOKEN=test-only; }
check_auth() { return 0; }
AUTH
cat > "$REPO/lib/assets.sh" <<'ASSETS'
prepare_provider_assets() { printf 'assets\n' >> "$SPY"; }
cleanup_provider_assets() { :; }
ASSETS
cat > "$REPO/lib/launch.sh" <<'LAUNCH'
launch_claude() {
  printf 'launch|%s|%s|%s|%s\n' "$1" "$MODEL_OPUS" "$MODEL_HAIKU" "$CONTEXT_TOKENS" >> "$SPY"
  shift 2
  printf 'arg:%s\n' "$@" >> "$SPY"
}
LAUNCH
cat > "$REPO/providers/demo.sh" <<'PROVIDER'
PROVIDER_NAME=demo
BASE_URL=https://unused.invalid
MODEL=large
MODEL_OPUS=large
MODEL_HAIKU=fast
CONTEXT_TOKENS=1000000
MAX_OUTPUT_TOKENS=8192
AUTO_COMPACT_TOKENS=700000
MODEL_CONTEXT_OVERRIDES='small=4096'
MODEL_ALIASES='small unknown'
MODELS_DISCOVERY=static
AUTH_MODE=none
PRE_START='PRE_START_SPY=$SPY; printf "hook:%s\n" "$_main_model" >> "$PRE_START_SPY"' # note: safe hook
POST_STOP=''
PROVIDER
CROUTER_ALLOW_UNSAFE_HOOKS=1
export CROUTER_ALLOW_UNSAFE_HOOKS
cat > "$TMP_DIR/claude" <<'CLAUDE'
#!/bin/sh
printf 'native\n'
CLAUDE
chmod +x "$TMP_DIR/claude" "$REPO/bin/crouter"
export HOME="$TMP_DIR/home" XDG_STATE_HOME="$TMP_DIR/state" SPY="$TMP_DIR/spy" CLAUDE_BIN="$TMP_DIR/claude" OLLAMA_QWEN38_PRICING_ALIASES=0
export NODE_BIN
NODE_BIN=$(command -v node)
run() { "${TEST_SHELL:-sh}" "$REPO/bin/crouter" "$@"; }
fail() { printf 'FAIL planning: %s\n' "$*" >&2; exit 1; }
run demo --model small --apply-only >/dev/null
[ ! -e "$SPY" ] || fail 'apply-only executed a hook/auth/asset/launch'
[ "$(cat "$XDG_STATE_HOME/crouter/last-model-demo")" = small ] || fail 'model not saved'
[ "$(cat "$XDG_STATE_HOME/crouter/demo-context")" = 4096 ] || fail 'model override not saved'
# A transient read error is not the same as never having selected a model.
# Transient failure now faults the authoritative record read, not a legacy
# compatibility mirror. An explicit model still bypasses remembered selection.
cat > "$TMP_DIR/read-error.cjs" <<'JS'
const fs=require('node:fs'),open=fs.openSync;
fs.openSync=function(file,...args){if(process.argv[2]==='remembered'&&String(file)===process.env.FAIL_RECORD)throw Object.assign(new Error('fixture read error'),{code:'EIO'});return open.call(this,file,...args);};
JS
(
  export NODE_OPTIONS="--require=$TMP_DIR/read-error.cjs" FAIL_RECORD="$XDG_STATE_HOME/crouter/selection-demo.json"
  before=$(cksum "$XDG_STATE_HOME/crouter/"*)
  for action in --plan --apply-only --set-default --once; do
    if run demo "$action" > "$TMP_DIR/out" 2> "$TMP_DIR/err"; then fail "$action ignored unreadable model"; fi
    grep -q 'cannot read saved model' "$TMP_DIR/err" || fail "missing diagnostic for $action"
    [ ! -s "$TMP_DIR/out" ] || fail "misleading output for $action"
  done
  run demo --model large --plan >/dev/null
  [ "$before" = "$(cksum "$XDG_STATE_HOME/crouter/"*)" ] || fail 'read error changed state'
  [ ! -e "$SPY" ] || fail 'read error reached launch'
)
run demo --plan > "$TMP_DIR/retry.json"
run demo --model small --plan > "$TMP_DIR/explicit.json"
cmp "$TMP_DIR/retry.json" "$TMP_DIR/explicit.json" || fail 'read retry lost model'
# A syntactically valid but damaged saved record cannot widen an existing cap.
record="$XDG_STATE_HOME/crouter/selection-demo.json"
cp "$record" "$TMP_DIR/good-record"
for bad_limit in 'true' '[1024]' '-5' '"4096"' '100000001'; do
  printf '{"schema_version":1,"provider":"demo","model":"small","context_length":%s,"max_output_tokens":null}\n' "$bad_limit" > "$record"
  before=$(cksum "$XDG_STATE_HOME/crouter/"*)
  for action in --plan --apply-only --set-default --once; do
    if run demo "$action" > "$TMP_DIR/out" 2> "$TMP_DIR/err"; then fail "$action accepted malformed context cap $bad_limit"; fi
    grep -q 'cannot read saved model limits' "$TMP_DIR/err" || fail "missing limit diagnostic for $action"
    [ ! -s "$TMP_DIR/out" ] || fail "misleading output for malformed cap"
  done
  [ "$before" = "$(cksum "$XDG_STATE_HOME/crouter/"*)" ] || fail 'malformed cap changed selection state'
  [ ! -e "$SPY" ] || fail 'malformed cap reached launch'
done
printf '{"schema_version":1,"provider":"demo","model":"small","context_length":4096,"max_output_tokens":{}}\n' > "$record"
if run demo --plan > "$TMP_DIR/out" 2> "$TMP_DIR/err"; then fail 'plan accepted malformed output cap'; fi
grep -q 'cannot read saved model limits' "$TMP_DIR/err"
cp "$TMP_DIR/good-record" "$record"
run demo --plan > "$TMP_DIR/repaired-record.json"
cmp "$TMP_DIR/retry.json" "$TMP_DIR/repaired-record.json" || fail 'repaired record lost original limits'
run demo --model unknown --apply-only >/dev/null
[ ! -e "$XDG_STATE_HOME/crouter/demo-context" ] || fail 'old context survived unknown'
[ ! -e "$SPY" ] || fail 'unknown save executed side effects'
run demo small -p 'hello --browse with spaces' >/dev/null
grep -qx 'hook:small' "$SPY" || fail 'hook did not see final model'
grep -qx 'launch|small|small|small|4096' "$SPY" || fail 'tier/context resolution wrong'
grep -qx 'arg:hello --browse with spaces' "$SPY" || fail 'Claude argument bytes changed'
[ "$(head -n 1 "$SPY")" = hook:small ] || fail 'unexpected ordering'
rm "$SPY"
run demo --model large --help >/dev/null
! grep -Eq '^(hook|auth|assets)' "$SPY" || fail 'help executed startup side effects'
rm "$SPY"
run demo --model large >/dev/null
grep -qx 'launch|large|large|fast|1000000' "$SPY" || fail 'default tier specialization overwritten'
rm "$SPY"
# A valid model selection may be saved before Claude has been installed.
(CLAUDE_BIN="$TMP_DIR/no-claude" run demo small --apply-only) >/dev/null
[ ! -e "$SPY" ] || fail 'save with missing Claude executed startup'
# Pointing the launcher back to itself must fail before hooks.
if (CLAUDE_BIN="$REPO/bin/crouter" run demo small) >"$TMP_DIR/self.out" 2>&1; then fail 'recursive binary accepted'; fi
[ ! -e "$SPY" ] || fail 'recursion check ran hooks'
# Actual remembered selection is scoped to this provider; unknown stale
# context from another model must not override an explicit alternate model.
run demo large --apply-only >/dev/null
run demo --model small >/dev/null
grep -qx 'launch|small|small|small|4096' "$SPY" || fail 'old window leaked into explicit selection'
printf 'ok launch planning: save-only, side-effect order, model-bound limits, tiers, argv, help, recursion\n'

# Exercise the actual OpenRouter declaration, launcher, and child environment.
# Only auth, asset initialization, and Claude itself are stubbed.
cp "$ROOT_DIR/providers/openrouter.sh" "$REPO/providers/"
cp "$ROOT_DIR/lib/launch.sh" "$ROOT_DIR/lib/launch-env.sh" "$REPO/lib/"
cat > "$CLAUDE_BIN" <<'CLAUDE'
#!/bin/sh
printf 'model=%s\n' "$ANTHROPIC_MODEL"
printf 'user=%s\n' "$USER"
printf 'base=%s\n' "$ANTHROPIC_BASE_URL"
printf 'context=%s\n' "${CLAUDE_CODE_MAX_CONTEXT_TOKENS:-}"
printf 'output=%s\n' "${CLAUDE_CODE_MAX_OUTPUT_TOKENS:-}"
printf 'compact=%s\n' "${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}"
printf 'tiers=%s,%s,%s,%s\n' "$ANTHROPIC_DEFAULT_OPUS_MODEL" "$ANTHROPIC_DEFAULT_SONNET_MODEL" "$ANTHROPIC_DEFAULT_HAIKU_MODEL" "$CLAUDE_CODE_SUBAGENT_MODEL"
printf 'arg=%s\n' "$@"
CLAUDE
rm "$SPY"
run openrouter 'nemotron 3.5 super vl' --plan > "$TMP_DIR/free-vl.json"
"$NODE_BIN" - "$TMP_DIR/free-vl.json" <<'NODE'
const assert = require('node:assert/strict');
const plan = require(process.argv[2]);
assert.equal(plan.model, 'nvidia/nemotron-3.5-super-vl:free');
assert.equal(plan.contextTokens, 1000000);
assert.equal(plan.maxOutputTokens, 131072);
assert.equal(plan.constraints.paidFallback, false);
NODE
[ ! -e "$SPY" ] || fail 'default free model plan initialized auth or assets'
saved=$(run openrouter --model 'qwen3.8 27b' --apply-only) || fail 'registered label cannot be saved'
[ "$saved" = 'openrouter: applied qwen/qwen3.8-27b (context=262144, effort=xhigh); no services started' ] || fail 'saved label plan differs from canonical model plan'
[ ! -e "$SPY" ] || fail 'OpenRouter apply-only initialized auth or assets'
selection_dir=$XDG_STATE_HOME/crouter
[ "$(cat "$selection_dir/last-model-openrouter")" = qwen/qwen3.8-27b ] || fail 'unresolved label saved'
[ "$("$NODE_BIN" "$REPO/lib/model-state.js" context openrouter qwen/qwen3.8-27b)" = 262144 ] || fail 'canonical model context not saved'

assert_qwen_launch() {
  run openrouter "$@" > "$TMP_DIR/openrouter.out" || fail 'OpenRouter launch failed'
  grep -Fxq 'model=qwen/qwen3.8-27b' "$TMP_DIR/openrouter.out" || fail 'child model not canonical'
  grep -Fxq 'context=262144' "$TMP_DIR/openrouter.out" || fail 'child context differs from saved plan'
  grep -Fxq 'output=' "$TMP_DIR/openrouter.out" || fail 'default model output cap leaked into Qwen'
  grep -Fxq 'compact=' "$TMP_DIR/openrouter.out" || fail 'default compact window leaked'
  grep -Fxq 'tiers=qwen/qwen3.8-27b,qwen/qwen3.8-27b,qwen/qwen3.8-27b,qwen/qwen3.8-27b' "$TMP_DIR/openrouter.out" || fail 'canonical tier configuration lost'
  grep -A 1 -Fx 'arg=--effort' "$TMP_DIR/openrouter.out" | grep -Fxq 'arg=xhigh' || fail 'child effort differs from apply-only preview'
}
assert_qwen_launch
assert_qwen_launch 'qwen3.8 27b'
assert_qwen_launch --model=qwen/qwen3.8-27b
assert_qwen_launch --model qwen3.8-27b
# Headless launch must not require a login-shell USER or LOGNAME.
(unset USER LOGNAME; assert_qwen_launch)
grep -Fxq "user=$(id -un)" "$TMP_DIR/openrouter.out" || fail 'headless username fallback lost'
run openrouter --model 'nemotron 3 ultra' > "$TMP_DIR/openrouter.out"
grep -Fxq 'model=nvidia/nemotron-3-ultra-550b-a55b:free' "$TMP_DIR/openrouter.out" || fail 'Nemotron label lost'
grep -A 1 -Fx 'arg=--effort' "$TMP_DIR/openrouter.out" | grep -Fxq 'arg=high' || fail 'Nemotron effort lost'
(CROUTER_MODEL_TIER_MODE=provider run openrouter vendor/other-model) > "$TMP_DIR/openrouter.out"
grep -Fxq 'tiers=vendor/other-model,vendor/other-model,vendor/other-model,vendor/other-model' "$TMP_DIR/openrouter.out" || fail 'OpenRouter lost single-model tier routing'
grep -Fxq 'context=' "$TMP_DIR/openrouter.out" || fail 'unknown model inherited the saved window'
! grep -Fxq 'arg=--effort' "$TMP_DIR/openrouter.out" || fail 'unknown model inherited the saved effort'

rm "$SPY"
before=$(cksum "$selection_dir/last-model-openrouter" "$selection_dir/openrouter-context" "$selection_dir/selection-openrouter.json")
for model in 'qwen3.8 27b:free' qwen3.8-27b:free qwen/qwen3.8-27b:free; do
  for action in --apply-only --; do
    if run openrouter --model "$model" "$action" > "$TMP_DIR/openrouter.out" 2>&1; then fail 'retired free model accepted'; fi
    grep -Fq 'retired model ID' "$TMP_DIR/openrouter.out" || fail 'retired model rejection lost'
  done
done
for model in 'unknown model' 'unknown?model'; do
  if run openrouter --model "$model" > "$TMP_DIR/openrouter.out" 2>&1; then fail 'invalid ID accepted'; fi
  grep -Fq 'invalid model ID' "$TMP_DIR/openrouter.out" || fail 'invalid ID rejection lost'
done
[ ! -e "$SPY" ] || fail 'rejected OpenRouter selection initialized auth or assets'
[ "$before" = "$(cksum "$selection_dir/last-model-openrouter" "$selection_dir/openrouter-context" "$selection_dir/selection-openrouter.json")" ] || fail 'rejected OpenRouter selection changed state'
printf 'ok CFG-07 OpenRouter aliases, canonical preview and launch, retired and invalid models\n'

# The preview uses the same frozen model resolution as every dispatcher path.
run openrouter --plan > "$TMP_DIR/remembered.json"
run openrouter 'qwen3.8 27b' --plan > "$TMP_DIR/positional.json"
run openrouter --model=qwen/qwen3.8-27b --plan > "$TMP_DIR/flag.json"
cmp "$TMP_DIR/remembered.json" "$TMP_DIR/positional.json"
cmp "$TMP_DIR/remembered.json" "$TMP_DIR/flag.json"
! grep -Fq 'test-only' "$TMP_DIR/remembered.json" || fail 'preview contains a credential'
[ ! -e "$SPY" ] || fail 'preview launched auth or assets'

cp "$ROOT_DIR/providers/ollama.sh" "$REPO/providers/"
mkdir "$TMP_DIR/bin"
cat > "$TMP_DIR/bin/curl" <<'CURL'
#!/bin/sh
url=
for _arg do
  case $_arg in http://*) url=$_arg ;; esac
done
printf 'curl:%s\n' "$url" >> "$SPY"
case $url in
  http://127.0.0.1:11434) printf 'Ollama running\n' ;;
  http://127.0.0.1:11434/api/show) printf '{"template":"{{ .Prompt }}","renderer":"qwen4"}' ;;
  http://127.0.0.1:11435/health) printf '{"service":"crouter-ollama-heartbeat","effort_cap":"","system_order_models":"qwen4-uncensored:35b-a3b-mlx"}' ;;
  *) exit 99 ;;
esac
CURL
chmod +x "$TMP_DIR/bin/curl"
export PATH="$TMP_DIR/bin:$PATH"
run ollama --model qwen4-uncensored --plan > "$TMP_DIR/q4.json"
run ollama --model qwen4-uncensored --apply-only > "$TMP_DIR/saved"
run ollama --plan > "$TMP_DIR/remembered-q4.json"
cmp "$TMP_DIR/q4.json" "$TMP_DIR/remembered-q4.json"
[ ! -e "$SPY" ] || fail 'local preview or save started a resource'
"$NODE_BIN" - "$TMP_DIR/q4.json" <<'NODE'
const assert = require('node:assert/strict');
const plan = require(process.argv[2]);
assert.equal(plan.schemaVersion, 1);
assert.equal(plan.model, 'qwen4-uncensored:35b-a3b-mlx');
assert.equal(plan.source.origin, 'http://127.0.0.1:11435');
assert.equal(plan.contextTokens, 1048576);
assert.equal(plan.maxOutputTokens, null);
assert.equal(plan.effort, 'xhigh');
assert.deepEqual(plan.services, ['ollama-heartbeat']);
assert.deepEqual(plan.assets.plugins, []);
assert.deepEqual(Object.values(plan.tiers), Array(4).fill('qwen4-uncensored:35b-a3b-mlx'));
NODE
run ollama > "$TMP_DIR/q4.out"
grep -Fxq 'model=qwen4-uncensored:35b-a3b-mlx' "$TMP_DIR/q4.out" || fail 'planned model did not reach Claude'
grep -Fxq 'base=http://127.0.0.1:11435' "$TMP_DIR/q4.out" || fail 'planned endpoint did not reach Claude'
grep -Fxq 'context=1048576' "$TMP_DIR/q4.out" || fail 'planned context did not reach Claude'
grep -A 1 -Fx 'arg=--effort' "$TMP_DIR/q4.out" | grep -Fxq 'arg=xhigh' || fail 'planned effort did not reach Claude'
rm "$SPY"

for alias_pair in qwen4=qwen4:35b-a3b-mlx inkling-unbound=inkling-2-mini-unbound-v3; do
  req_id=${alias_pair%=*}
  canon_id=${alias_pair#*=}
  run ollama --model "$canon_id:latest" --plan > "$TMP_DIR/tagged.json"
  run ollama --model "$req_id" --apply-only > "$TMP_DIR/applied"
  run ollama --plan > "$TMP_DIR/saved.json"
  "$NODE_BIN" - "$TMP_DIR/tagged.json" "$TMP_DIR/saved.json" "$canon_id" <<'NODE'
const assert = require('node:assert/strict');
const [taggedFile, savedFile, expected] = process.argv.slice(2);
for (const file of [taggedFile, savedFile]) {
  const plan = require(file);
  assert.equal(plan.model, expected);
  assert.equal(plan.contextTokens, 1048576);
  assert.equal(plan.source.origin, 'http://127.0.0.1:11435');
  assert.deepEqual(plan.services, ['ollama-heartbeat']);
  assert.deepEqual(Object.values(plan.tiers), Array(4).fill(expected));
}
NODE
  [ "$(cat "$selection_dir/last-model-ollama")" = "$canon_id" ] || fail 'canonical ID was not persisted'
done
[ ! -e "$SPY" ] || fail 'alias preview or save started a resource'

run demo large > "$TMP_DIR/large.out"
grep -Fxq 'output=8192' "$TMP_DIR/large.out" || fail 'configured output cap not sent to Claude'
run demo unknown > "$TMP_DIR/unknown.out"
for limit in context output compact; do
  grep -Fxq "$limit=" "$TMP_DIR/unknown.out" || fail "$limit leaked to an unknown model"
done
printf 'ok CFG-01/02/04 immutable preview, active local services, Claude environment and failure isolation\n'

# Use the public CLI writer to set a tighter per-model cap. The provider
# default, saved record, JSON preview and actual child must agree after reload.
"$NODE_BIN" "$REPO/lib/model-state.js" write openrouter qwen/qwen3.8-27b 131072 32768
run openrouter 'qwen3.8 27b' --plan > "$TMP_DIR/tight-context.json"
"$NODE_BIN" - "$TMP_DIR/tight-context.json" <<'NODE'
const assert = require('node:assert/strict');
const plan = require(process.argv[2]);
assert.equal(plan.contextTokens, 131072);
assert.equal(plan.maxOutputTokens, 32768);
NODE
run openrouter --model qwen/qwen3.8-27b > "$TMP_DIR/tight-context.out"
grep -Fxq 'context=131072' "$TMP_DIR/tight-context.out" || fail 'provider policy raised the saved context limit'
grep -Fxq 'output=32768' "$TMP_DIR/tight-context.out" || fail 'saved output limit was lost'
