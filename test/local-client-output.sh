#!/bin/sh
# Real declarations/planner/env-i launcher; no native services or model requests.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
fail() { printf 'FAIL local client output: %s\n' "$*" >&2; exit 1; }
REPO="$TMP_DIR/repo with spaces"
FIXTURE_HOME="$TMP_DIR/home with spaces"
mkdir -p "$REPO/bin" "$REPO/lib" "$REPO/providers" "$FIXTURE_HOME" "$TMP_DIR/bin"
cp "$ROOT_DIR/bin/crouter" "$ROOT_DIR/bin/crouter-models" "$REPO/bin/"
cp "$ROOT_DIR/VERSION" "$REPO/"
cp "$ROOT_DIR"/lib/*.sh "$ROOT_DIR"/lib/*.js "$ROOT_DIR"/lib/*.mjs "$REPO/lib/"
cp "$ROOT_DIR/providers/ollama.sh" "$ROOT_DIR/providers/bonsai.sh" "$REPO/providers/"
for provider in ollama bonsai; do
  cat >> "$REPO/providers/$provider.sh" <<'LIFECYCLE'
# The fixture preserves pure MODEL_SETUP and replaces only resource boundaries.
PRE_START='printf "start:%s\n" "$MODEL_SERVICE" >> "$FIXTURE_SPY"'
POST_STOP=':'
LIFECYCLE
done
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
    USER=crouter-fixture OLLAMA_QWEN38_PRICING_ALIASES="$pricing" OLLAMA_SONGE="$songe" \
    OLLAMA_SONGE_HUIHUI_MLX="${huihui_mlx:-0}" MLX_UPSTREAM_HOST=mlx.fixture.invalid MLX_UPSTREAM_PORT=18080 \
    CLAUDE_BIN="$TMP_DIR/claude with spaces" NODE_BIN="$NODE_BIN" PATH="$TMP_DIR/bin:$PATH" \
    "${TEST_SHELL:-sh}" "$REPO/bin/crouter" "$@"
}
write_selection() {
  HOME="$FIXTURE_HOME" XDG_STATE_HOME="$TMP_DIR/state" \
    "$NODE_BIN" "$REPO/lib/model-state.js" write "$1" "$2" 262144 "$3"
}
assert_plan() {
  "$NODE_BIN" - "$1" "$2" "$3" "$4" "$5" <<'NODE'
const assert = require('node:assert/strict');
const [file, model, effort, origin, output] = process.argv.slice(2);
const p = require(file);
assert.equal(p.model, model);
assert.equal(p.contextTokens, 262144);
assert.equal(p.maxOutputTokens, output === 'unknown' ? null : Number(output));
assert.equal(p.client.outputBudgetTokens, output === 'unknown' ? 128000 : Number(output));
assert.equal(p.client.outputBudgetSource, output === 'unknown' ? 'provider-client-fallback' : 'model-limit');
assert.equal(p.source.origin, origin);
assert.equal(p.effort, effort);
assert.deepEqual(Object.values(p.tiers), Array(4).fill(model));
NODE
}
assert_launch() {
  _launch_provider=$1 _launch_requested=$2 _launch_expected=$3 _launch_output=$4
  invoke "$_launch_provider" --model "$_launch_requested" --once -- -p 'a prompt with spaces' > "$TMP_DIR/launched"
  grep -Fxq "model=$_launch_expected" "$TMP_DIR/launched" || fail 'real model ID changed'
  grep -Fxq "output=$_launch_output" "$TMP_DIR/launched" || fail 'client output budget did not reach stub Claude'
  grep -Fxq 'context=262144' "$TMP_DIR/launched" || fail 'model context changed'
  grep -Fxq 'private=clean' "$TMP_DIR/launched" || fail 'env-i isolation lost'
  grep -Fxq 'arg=a prompt with spaces' "$TMP_DIR/launched" || fail 'argument whitespace changed'
  ! grep -Fq unexpected-resource "$TMP_DIR/spy" || fail 'fixture crossed a model-service boundary'
  rm "$TMP_DIR/spy"
}

for pricing in 0 1; do
  for songe in 0 1; do
    for huihui_mlx in 0 1; do
    for requested in qwen3.8:27b-dflash dflash/qwen3.8-27b dflash/qwen3.8-27b:latest \
      qwen3.8-abliterated:27b-dflash abliterated-dflash/qwen3.8-27b abliterated-dflash/qwen3.8-27b:latest \
      qwen3.6-hauhau:35b-a3b-q4_k_p; do
      expected=$requested effort=medium
      case $requested in
        dflash/qwen3.8-27b:latest) expected=dflash/qwen3.8-27b ;;
        abliterated-dflash/qwen3.8-27b:latest) expected=abliterated-dflash/qwen3.8-27b ;;
        qwen3.8:27b-dflash) [ "$pricing" = 0 ] || expected=dflash/qwen3.8-27b ;;
        qwen3.8-abliterated:27b-dflash) [ "$pricing" = 0 ] || expected=abliterated-dflash/qwen3.8-27b ;;
      esac
      case $expected in
        qwen3.8:27b-dflash|dflash/qwen3.8-27b) effort=xhigh ;;
        qwen3.6-hauhau:35b-a3b-q4_k_p) effort=max ;;
      esac
      origin=http://127.0.0.1:11435
      invoke ollama --model "$requested" --plan > "$TMP_DIR/plan.json"
      assert_plan "$TMP_DIR/plan.json" "$expected" "$effort" "$origin" unknown
      [ ! -e "$TMP_DIR/spy" ] || fail 'pure plan started auth, assets, services or network'
      assert_launch ollama "$requested" "$expected" 128000
    done
    # Retain the user's remembered abliterated choice without changing bare crouter.
    write_selection ollama abliterated-dflash/qwen3.8-27b ''
    printf 'openrouter\n' > "$TMP_DIR/state/crouter/selection"
    invoke ollama --plan > "$TMP_DIR/default.json"
    origin=http://127.0.0.1:11435
    assert_plan "$TMP_DIR/default.json" abliterated-dflash/qwen3.8-27b medium "$origin" unknown
    [ "$(cat "$TMP_DIR/state/crouter/selection")" = openrouter ] || fail 'bare crouter target changed'
    [ ! -e "$TMP_DIR/spy" ] || fail 'remembered plan started a resource'
    done
  done
done
# Retired flags must never select the removed Songe bridge. The matrix above
# exercises both flags with every native alias and verifies the direct origin.
hauhau=qwen3.6-hauhau:35b-a3b-mlx
for pricing in 0 1; do
  for songe in 0 1; do
    for huihui_mlx in 0 1; do
      for retired in "$hauhau" "$hauhau:latest"; do
      for mode in --plan --apply-only --once; do
        if invoke ollama --model "$retired" "$mode" > "$TMP_DIR/retired.out" 2> "$TMP_DIR/retired.err"; then
          fail "retired MLX model accepted: $mode"
        fi
        grep -Fq 'crouter splash --model qwen3.6' "$TMP_DIR/retired.err" || fail 'retired MLX model did not explain the Splash replacement'
        [ ! -e "$TMP_DIR/spy" ] || fail 'retired MLX model started auth, assets, services or network'
      done
      done
    done
  done
done
# A remembered retired model also fails before resource acquisition.
write_selection ollama "$hauhau" ''
if invoke ollama --plan > "$TMP_DIR/retired-default.out" 2> "$TMP_DIR/retired-default.err"; then
  fail 'remembered retired MLX model accepted'
fi
grep -Fq 'crouter splash --model qwen3.6' "$TMP_DIR/retired-default.err" || fail 'remembered retired model lacked migration command'
[ ! -e "$TMP_DIR/spy" ] || fail 'remembered retired model started a resource'
write_selection ollama abliterated-dflash/qwen3.8-27b ''
cat > "$TMP_DIR/bin/ollama" <<'OLLAMA'
#!/bin/sh
[ "$1" = list ] || exit 97
printf 'NAME ID SIZE MODIFIED\nqwen3.6-hauhau:35b-a3b-q4_k_p dummy 20G now\nqwen3.6-hauhau:35b-a3b-mlx old 20G now\nqwen3.6-hauhau:35b-a3b-mlx:latest old 20G now\ninkling-2-mini old 18G now\ninkling-2-mini:latest old 18G now\n'
OLLAMA
chmod +x "$TMP_DIR/bin/ollama"
invoke all --check > "$TMP_DIR/unified"
grep -q '^ollama:' "$TMP_DIR/unified" || fail 'unified fixture omitted the Ollama provider'
invoke provider show ollama > "$TMP_DIR/ollama-metadata"
grep -Fq 'qwen3.6-hauhau:35b-a3b-q4_k_p' "$TMP_DIR/ollama-metadata" || fail 'model seeds omitted native Hauhau GGUF'
! grep -Fq "$hauhau" "$TMP_DIR/ollama-metadata" || fail 'unified model seeds advertised a model requiring session setup'
[ ! -e "$TMP_DIR/spy" ] || fail 'unified validation started a resource'
huihui_mlx=0
pricing=1 songe=1
for requested in bonsai ternary-bonsai-2.5-27b; do
  invoke bonsai --model "$requested" --plan > "$TMP_DIR/bonsai.json"
  assert_plan "$TMP_DIR/bonsai.json" ternary-bonsai-2.5-27b max http://127.0.0.1:11439 unknown
  [ ! -e "$TMP_DIR/spy" ] || fail 'Bonsai plan started a resource'
  assert_launch bonsai "$requested" ternary-bonsai-2.5-27b 128000
done
invoke bonsai --plan > "$TMP_DIR/bonsai-default.json"
assert_plan "$TMP_DIR/bonsai-default.json" ternary-bonsai-2.5-27b max http://127.0.0.1:11439 unknown
invoke bonsai --apply-only > "$TMP_DIR/saved"
"$NODE_BIN" - "$TMP_DIR/state/crouter/selection-bonsai.json" <<'NODE'
const assert = require('node:assert/strict');
assert.equal(require(process.argv[2]).max_output_tokens, null);
NODE
[ ! -e "$TMP_DIR/spy" ] || fail 'save-only persisted or started a service budget'

for provider in ollama bonsai; do
  case $provider in ollama) model=abliterated-dflash/qwen3.8-27b; effort=medium; origin=http://127.0.0.1:11435 ;;
    bonsai) model=ternary-bonsai-2.5-27b; effort=max; origin=http://127.0.0.1:11439 ;; esac
  write_selection "$provider" "$model" 8192
  invoke "$provider" --plan > "$TMP_DIR/limited.json"
  assert_plan "$TMP_DIR/limited.json" "$model" "$effort" "$origin" 8192
  [ ! -e "$TMP_DIR/spy" ] || fail 'limited plan started a resource'
  assert_launch "$provider" "$model" "$model" 8192
done

for requested in deepseek-v4-flash:q8 qwen3.8-27b qwen3.8-27b-heretic:q4 \
  qwen3.8:27b-dflash-custom qwen3.6-hauhau:35b-a3b-q4_k_p-extra unrelated-model; do
  invoke ollama --model "$requested" --plan > "$TMP_DIR/unrelated.json"
  "$NODE_BIN" - "$TMP_DIR/unrelated.json" <<'NODE'
const assert = require('node:assert/strict');
const p = require(process.argv[2]);
assert.equal(p.maxOutputTokens, null);
assert.equal(p.client.outputBudgetTokens, undefined);
assert.equal(p.client.outputBudgetSource, undefined);
NODE
  [ ! -e "$TMP_DIR/spy" ] || fail 'unrelated plan started a resource'
  invoke ollama --model "$requested" --once > "$TMP_DIR/unrelated-launch"
  grep -Fxq 'output=unset' "$TMP_DIR/unrelated-launch" || fail 'client budget leaked to another Ollama model'
  rm "$TMP_DIR/spy"
done
# Reusing pure MODEL_SETUP must clear a prior matching choice despite retired flags.
ROOT_DIR="$REPO" PROVIDERS_DIR="$REPO/providers" STATE_DIR="$TMP_DIR/registry" \
  OLLAMA_SONGE=1 OLLAMA_SONGE_HUIHUI_MLX=1 OLLAMA_QWEN38_PRICING_ALIASES=0 "${TEST_SHELL:-sh}" -c '
  set -eu
  die() { printf "%s\n" "$*" >&2; exit 1; }
  . "$ROOT_DIR/lib/provider.sh"
  load_provider ollama
  ollama_model_plan qwen3.8:27b-dflash
  [ "$CLIENT_OUTPUT_TOKENS" = 128000 ]
  ollama_model_plan unrelated-model
  [ -z "$CLIENT_OUTPUT_TOKENS" ]
  load_provider bonsai
  [ "$CLIENT_OUTPUT_TOKENS" = 128000 ]
  load_provider ollama
  [ -z "$CLIENT_OUTPUT_TOKENS" ]
  ollama_model_plan qwen3.6-hauhau:35b-a3b-q4_k_p
  [ "$CLIENT_OUTPUT_TOKENS" = 128000 ]
  ollama_model_plan deepseek-v4-flash:q8
  [ -z "$CLIENT_OUTPUT_TOKENS" ]' || fail 'model/provider setup retained a scoped client fallback'
# Preserve the concurrently configured Ollama Unbound 1M route, separately
# from direct llama-cpp512K. Alias planning remains side-effect-free.
for requested in inkling-2-mini-unbound-v3 inkling-2-mini-unbound-v3:latest; do
  invoke ollama --model "$requested" --plan > "$TMP_DIR/unbound-ollama.json"
  "$NODE_BIN" - "$TMP_DIR/unbound-ollama.json" <<'NODE'
const assert = require('node:assert/strict');
const p = require(process.argv[2]);
assert.equal(p.model, 'inkling-2-mini-unbound-v3');
assert.equal(p.contextTokens, 1048576);
assert.equal(p.maxOutputTokens, null);
assert.equal(p.client.outputBudgetTokens, 128000);
assert.equal(p.source.origin, 'http://127.0.0.1:11435');
NODE
  [ ! -e "$TMP_DIR/spy" ] || fail 'Unbound metadata plan started a resource'
done
printf 'ok local client output: exact Qwen/Bonsai IDs, aliases and retired-flag isolation, remembered selection, explicit limits and isolated fallback\n'
