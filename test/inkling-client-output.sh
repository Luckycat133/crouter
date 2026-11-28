#!/bin/sh
# Real provider, planner and env-i launcher; native lifecycle and Claude are stubs.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
fail() { printf 'FAIL Inkling client output: %s\n' "$*" >&2; exit 1; }
REPO="$TMP_DIR/repo with spaces"
FIXTURE_HOME="$TMP_DIR/home with spaces"
mkdir -p "$REPO/bin" "$REPO/lib" "$REPO/providers" "$FIXTURE_HOME" "$TMP_DIR/bin"
cp "$ROOT_DIR/bin/crouter" "$ROOT_DIR/bin/crouter-models" "$REPO/bin/"
cp "$ROOT_DIR/VERSION" "$REPO/"
cp "$ROOT_DIR"/lib/*.sh "$ROOT_DIR"/lib/*.js "$ROOT_DIR"/lib/*.mjs "$REPO/lib/"
cp "$ROOT_DIR/providers/llama-cpp.sh" "$ROOT_DIR/providers/mlx-vlm.sh" "$REPO/providers/"
mv "$REPO/lib/llama-cpp-runtime.sh" "$REPO/lib/llama-cpp-runtime-original.sh"
mv "$REPO/lib/inkling-runtime.sh" "$REPO/lib/inkling-runtime-original.sh"
cat > "$REPO/lib/llama-cpp-runtime.sh" <<'RUNTIME'
. "$ROOT_DIR/lib/llama-cpp-runtime-original.sh"
llama_cpp_start() { printf 'start:llama-cpp\n' >> "$FIXTURE_SPY"; }
llama_cpp_stop() { printf 'stop:llama-cpp\n' >> "$FIXTURE_SPY"; }
RUNTIME
cat > "$REPO/lib/inkling-runtime.sh" <<'RUNTIME'
. "$ROOT_DIR/lib/inkling-runtime-original.sh"
inkling_start() { printf 'start:mlx-vlm\n' >> "$FIXTURE_SPY"; }
inkling_stop() { printf 'stop:mlx-vlm\n' >> "$FIXTURE_SPY"; }
RUNTIME
cat > "$REPO/lib/auth.sh" <<'AUTH'
is_dual_source() { return 1; }
resolve_auth() { AUTH_TOKEN=; printf 'auth\n' >> "$FIXTURE_SPY"; }
check_auth() { return 0; }
AUTH
: > "$REPO/lib/key-mgmt.sh"
cat > "$REPO/lib/assets.sh" <<'ASSETS'
prepare_provider_assets() { printf 'assets\n' >> "$FIXTURE_SPY"; }
cleanup_provider_assets() { :; }
ASSETS
cat > "$REPO/providers/plain.sh" <<'PROVIDER'
PROVIDER_NAME=plain
BASE_URL=https://unused.invalid
MODEL=plain-model
MODELS_DISCOVERY=static
AUTH_MODE=none
PROVIDER
cp "$REPO/providers/plain.sh" "$REPO/providers/invalid.sh"
cat >> "$REPO/providers/invalid.sh" <<'PROVIDER'
CLIENT_OUTPUT_TOKENS=$FIXTURE_CLIENT_OUTPUT
PROVIDER
for name in curl lsof nohup; do
  cat > "$TMP_DIR/bin/$name" <<'BOUNDARY'
#!/bin/sh
printf 'unexpected-resource:%s\n' "$0" >> "$FIXTURE_SPY"
exit 97
BOUNDARY
  chmod +x "$TMP_DIR/bin/$name"
done
cat > "$TMP_DIR/claude with spaces" <<'CLAUDE'
#!/bin/sh
printf 'model=%s\n' "$ANTHROPIC_MODEL"
printf 'context=%s\n' "${CLAUDE_CODE_MAX_CONTEXT_TOKENS-unset}"
printf 'output=%s\n' "${CLAUDE_CODE_MAX_OUTPUT_TOKENS-unset}"
printf 'private=%s\n' "${FIXTURE_SPY-clean}"
printf 'arg=%s\n' "$@"
CLAUDE
chmod +x "$TMP_DIR/claude with spaces"
NODE_BIN=$(command -v node)
invoke() {
  HOME="$FIXTURE_HOME" XDG_STATE_HOME="$TMP_DIR/state" FIXTURE_SPY="$TMP_DIR/spy" \
    FIXTURE_CLIENT_OUTPUT="${fixture_client_output:-128000}" USER=crouter-fixture \
    CLAUDE_BIN="$TMP_DIR/claude with spaces" NODE_BIN="$NODE_BIN" PATH="$TMP_DIR/bin:$PATH" \
    "${TEST_SHELL:-sh}" "$REPO/bin/crouter" "$@"
}
write_output_limit() {
  HOME="$FIXTURE_HOME" XDG_STATE_HOME="$TMP_DIR/state" \
    "$NODE_BIN" "$REPO/lib/model-state.js" write "$1" "$2" "$3" "$4"
}
assert_plan() {
  "$NODE_BIN" - "$1" "$2" "$3" "$4" <<'NODE'
const assert = require('node:assert/strict');
const [file, model, context, output] = process.argv.slice(2);
const p = require(file);
assert.equal(p.model, model);
assert.equal(p.contextTokens, Number(context));
assert.equal(p.maxOutputTokens, output === 'unknown' ? null : Number(output));
assert.equal(p.client.outputBudgetTokens, output === 'unknown' ? 128000 : Number(output));
assert.equal(p.client.outputBudgetSource, output === 'unknown' ? 'provider-client-fallback' : 'model-limit');
NODE
}

for provider in llama-cpp mlx-vlm; do
  case $provider in
    llama-cpp) model=inkling-2-mini-unbound-v3; context=524288 ;;
    mlx-vlm) model=inkling-2-mini:latest; context=1048576 ;;
  esac
  invoke "$provider" --plan > "$TMP_DIR/plan.json"
  assert_plan "$TMP_DIR/plan.json" "$model" "$context" unknown
  invoke "$provider" --apply-only > "$TMP_DIR/applied"
  [ ! -e "$TMP_DIR/spy" ] || fail 'plan/apply-only touched auth, services or assets'
  "$NODE_BIN" - "$TMP_DIR/state/crouter/selection-$provider.json" <<'NODE'
const assert = require('node:assert/strict');
assert.equal(require(process.argv[2]).max_output_tokens, null);
NODE
  invoke "$provider" --once -- -p 'a prompt with spaces' > "$TMP_DIR/launched"
  grep -Fxq "model=$model" "$TMP_DIR/launched" || fail 'native model identity changed'
  grep -Fxq "context=$context" "$TMP_DIR/launched" || fail 'native model context changed'
  grep -Fxq 'output=128000' "$TMP_DIR/launched" || fail 'fallback did not reach Claude stub'
  grep -Fxq 'private=clean' "$TMP_DIR/launched" || fail 'env-i isolation lost'
  grep -Fxq 'arg=a prompt with spaces' "$TMP_DIR/launched" || fail 'prompt/path whitespace changed'
  ! grep -Fq unexpected-resource "$TMP_DIR/spy" || fail 'fixture crossed a real service boundary'
  rm "$TMP_DIR/spy"
  # Model-bound explicit limits, whether lower or higher, retain their priority.
  for limit in 8192 262144; do
    write_output_limit "$provider" "$model" "$context" "$limit"
    invoke "$provider" --plan > "$TMP_DIR/limited.json"
    assert_plan "$TMP_DIR/limited.json" "$model" "$context" "$limit"
    [ ! -e "$TMP_DIR/spy" ] || fail 'limited plan started a resource'
    invoke "$provider" --once > "$TMP_DIR/limited-launch"
    grep -Fxq "output=$limit" "$TMP_DIR/limited-launch" || fail 'fallback replaced explicit output limit'
    rm "$TMP_DIR/spy"
  done
done

# A second provider load in one shell must not retain Inkling's client policy.
ROOT_DIR="$REPO" PROVIDERS_DIR="$REPO/providers" STATE_DIR="$TMP_DIR/registry" \
  "${TEST_SHELL:-sh}" -c '
  die() { printf "%s\n" "$*" >&2; exit 1; }
  . "$ROOT_DIR/lib/provider.sh"
  load_provider llama-cpp
  [ "$CLIENT_OUTPUT_TOKENS" = 128000 ]
  load_provider plain
  [ -z "$CLIENT_OUTPUT_TOKENS" ]
  load_provider mlx-vlm
  [ "$CLIENT_OUTPUT_TOKENS" = 128000 ]
  load_provider plain
  [ -z "$CLIENT_OUTPUT_TOKENS" ]' || fail 'provider client budget leaked across loads'
invoke plain --plan > "$TMP_DIR/plain.json"
"$NODE_BIN" - "$TMP_DIR/plain.json" <<'NODE'
const assert = require('node:assert/strict');
const p = require(process.argv[2]);
assert.equal(p.maxOutputTokens, null);
assert.equal(p.client.outputBudgetTokens, undefined);
assert.equal(p.client.outputBudgetSource, undefined);
NODE
[ ! -e "$TMP_DIR/spy" ] || fail 'plain plan started a resource'
(CLAUDE_CODE_MAX_OUTPUT_TOKENS=17 invoke plain --once) > "$TMP_DIR/plain-launch"
grep -Fxq 'output=unset' "$TMP_DIR/plain-launch" || fail 'fallback or inherited environment leaked into another provider'
rm "$TMP_DIR/spy"
for fixture_client_output in -1 0 0128 1.5 bad 100000001 1000000000; do
  if invoke invalid --plan > "$TMP_DIR/invalid.out" 2> "$TMP_DIR/invalid.err"; then fail 'invalid client budget accepted'; fi
  grep -Fq 'invalid client output token budget' "$TMP_DIR/invalid.err" || fail 'invalid budget diagnostic lost'
  [ ! -e "$TMP_DIR/spy" ] || fail 'invalid budget reached startup'
done
printf 'ok Inkling client output: distinct fallback metadata, real launcher env, explicit limits, isolated providers, no model services\n'
