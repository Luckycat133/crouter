#!/bin/sh
# Real dispatcher and env-i launcher, fake native endpoint and adapter process.
# This covers PRE_START after build_launch_plan has sealed MODEL_SERVICE.
set -eu
# Exercise the synchronous native identity/ownership contract; early-entry
# orchestration is covered separately in local-fast-entry.sh.
export CROUTER_LOCAL_WAIT_FOR_READY=1
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=$(mktemp -d)
cleanup() {
  if [ -s "$TMP_DIR/adapter-pid" ]; then
    kill "$(cat "$TMP_DIR/adapter-pid")" 2>/dev/null || true
  fi
  if [ -s "$TMP_DIR/native-pid" ]; then
    kill "$(cat "$TMP_DIR/native-pid")" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM
REPO="$TMP_DIR/repo with spaces"
mkdir -p "$REPO/bin" "$REPO/lib" "$REPO/providers" "$TMP_DIR/home" "$TMP_DIR/bin" "$TMP_DIR/demo/models"
if [ "${FIXTURE_MLX_SYMLINK:-0}" = 1 ]; then
  mkdir -p "$TMP_DIR/actual pack"
  ln -s "$TMP_DIR/actual pack" "$TMP_DIR/demo/models/Ternary-Bonsai-2.5-27B-mlx-2bit"
else
  mkdir -p "$TMP_DIR/demo/models/Ternary-Bonsai-2.5-27B-mlx-2bit"
fi
mkdir -p "$TMP_DIR/demo/scripts"
mkdir -p "$TMP_DIR/demo/gguf"
: > "$TMP_DIR/demo/gguf/bonsai25.gguf"
: > "$TMP_DIR/demo/gguf/wrong.gguf"
printf '#!/bin/sh\nexit 99\n' > "$TMP_DIR/demo/scripts/start_mlx_server.sh"
chmod +x "$TMP_DIR/demo/scripts/start_mlx_server.sh"
if [ "${FIXTURE_WRAPPER_PRESENT:-0}" = 1 ]; then
  cat > "$TMP_DIR/demo/scripts/start_bonsai25_agent_server.sh" <<'WRAPPER'
#!/bin/sh
[ "$#" = 1 ] && [ "$1" = --check ] || exit 98
printf 'check\n' >> "$FIXTURE_DIR/wrapper-checks"
printf '{"model_path":"%s/gguf/bonsai25.gguf"}\n' "$BONSAI_DEMO_DIR"
WRAPPER
  chmod +x "$TMP_DIR/demo/scripts/start_bonsai25_agent_server.sh"
fi
cp "$ROOT_DIR/bin/crouter" "$REPO/bin/"
cp "$ROOT_DIR/VERSION" "$REPO/"
cp "$ROOT_DIR"/lib/*.sh "$ROOT_DIR"/lib/*.js "$ROOT_DIR"/lib/*.mjs "$REPO/lib/"
mv "$REPO/lib/legacy-local-runtime.js" "$REPO/lib/legacy-local-runtime-under-test.js"
cp "$ROOT_DIR/test/legacy-native-shell-fixture.js" "$REPO/lib/legacy-local-runtime.js"
cp "$ROOT_DIR/providers/bonsai.sh" "$REPO/providers/"
cat > "$REPO/lib/auth.sh" <<'AUTH'
is_dual_source() { return 1; }
resolve_auth() { AUTH_TOKEN=; }
AUTH
: > "$REPO/lib/key-mgmt.sh"
cat > "$REPO/lib/assets.sh" <<'ASSETS'
prepare_provider_assets() { :; }
cleanup_provider_assets() { :; }
ASSETS
cat > "$TMP_DIR/bin/curl" <<'CURL'
#!/bin/sh
for arg do case $arg in http://*) url=$arg ;; esac; done
case $url in
  http://127.0.0.1:8081/health)
    printf 'health\n' >> "$FIXTURE_DIR/native-probes"
    [ "$FIXTURE_NATIVE_STATE" != absent ] || [ -s "$FIXTURE_DIR/native-pid" ] || exit 1
    if [ "$FIXTURE_NATIVE_BACKEND" = gguf ]; then
      printf '{"status":"ok"}'
    else
      model=$BONSAI_DEMO_DIR/models/Ternary-Bonsai-2.5-27B-mlx-2bit
      [ "$FIXTURE_MLX_SYMLINK" != 1 ] || model="$FIXTURE_DIR/actual pack"
      [ "$FIXTURE_IDENTITY" != wrong-path ] || model=$BONSAI_DEMO_DIR
      printf '{"status":"healthy","loaded_model":"%s"}' "$model"
    fi ;;
  http://127.0.0.1:8081/v1/models)
    if [ "$FIXTURE_NATIVE_BACKEND" = gguf ]; then
      alias=ternary-bonsai-2.5-27b
      [ "$FIXTURE_IDENTITY" != wrong-alias ] || alias=other-model
      printf '{"data":[{"id":"%s"}]}' "$alias"
    else
      printf '{"data":[{"id":"%s"}]}' "$BONSAI_DEMO_DIR/models/Ternary-Bonsai-2.5-27B-mlx-2bit"
    fi ;;
  http://127.0.0.1:8081/props)
    model=bonsai25
    [ "$FIXTURE_IDENTITY" != wrong-path ] || model=wrong
    printf '{"model_path":"%s/gguf/%s.gguf"}' "$BONSAI_DEMO_DIR" "$model" ;;
  http://127.0.0.1:11439/health)
    [ -s "$FIXTURE_DIR/adapter-pid" ] || exit 1
    printf 'health\n' >> "$FIXTURE_DIR/adapter-probes"
    if [ "$FIXTURE_NATIVE_BACKEND" = gguf ]; then model=ternary-bonsai-2.5-27b; else model=$BONSAI_DEMO_DIR/models/Ternary-Bonsai-2.5-27B-mlx-2bit; fi
    printf '{"service":"crouter-mlx-anthropic-adapter","model":"ternary-bonsai-2.5-27b","upstream":"127.0.0.1:8081","upstream_model":"%s","inherit_defaults":true}' "$model" ;;
  *) exit 99 ;;
esac
CURL
cat > "$TMP_DIR/bin/lsof" <<'LSOF'
#!/bin/sh
# Only the native fixture service already exists.
case " $* " in
  *' -iTCP:11438 '*) exit 0 ;;
  *' -i4TCP@127.0.0.1:11439 '*)
    [ -s "$FIXTURE_DIR/adapter-pid" ] || exit 1
    pid=$(cat "$FIXTURE_DIR/adapter-pid")
    case "$FIXTURE_ADAPTER_OWNER" in
      spawned) ;;
      wrong-pid) pid=$((pid + 1)) ;;
      unavailable) exit 1 ;;
      changed)
        if [ -e "$FIXTURE_DIR/adapter-probes" ]; then pid=$((pid + 1)); fi ;;
    esac
    printf 'p%s\nu%s\n' "$pid" "$(id -u)" ;;
  *' -iTCP:8081 '*)
    [ "$FIXTURE_NATIVE_STATE" != absent ] || [ -s "$FIXTURE_DIR/native-pid" ] || exit 1
    printf 'p12345\nu%s\n' "$(id -u)" ;;
  *' -i4TCP@127.0.0.1:8081 '*)
    [ "$FIXTURE_NATIVE_STATE" != absent ] || [ -s "$FIXTURE_DIR/native-pid" ] || exit 1
    pid=12345
    if [ -s "$FIXTURE_DIR/native-pid" ]; then pid=$(cat "$FIXTURE_DIR/native-pid"); fi
    case "$FIXTURE_OWNER" in
      current) printf 'p%s\nu%s\n' "$pid" "$(id -u)" ;;
      different) printf 'p%s\nu%s\n' "$pid" "$(($(id -u) + 1))" ;;
      ambiguous) printf 'p%s\nu%s\np12346\nu%s\n' "$pid" "$(id -u)" "$(id -u)" ;;
      unavailable) exit 1 ;;
      changed)
        if [ -e "$FIXTURE_DIR/native-probes" ]; then pid=12346; fi
        printf 'p%s\nu%s\n' "$pid" "$(id -u)" ;;
    esac ;;
  *) exit 1 ;;
esac
LSOF
cat > "$TMP_DIR/bin/nohup" <<'NOHUP'
#!/bin/sh
if [ "$1" != node ]; then
  if [ "$FIXTURE_WRAPPER_PRESENT" = 1 ]; then
    [ "$1" = "$BONSAI_DEMO_DIR/scripts/start_bonsai25_agent_server.sh" ] || exit 91
  else
    [ "$1" = "$BONSAI_DEMO_DIR/scripts/start_mlx_server.sh" ] || exit 91
    [ "$BONSAI_FAMILY:$BONSAI_MODEL:$PORT" = bonsai25:27B:8081 ] || exit 96
  fi
  [ "$#" = 1 ] || exit 95
  printf '%s\n' "$1" > "$FIXTURE_DIR/native-launcher"
  printf '%s\n' "$$" > "$FIXTURE_DIR/native-pid"
  exec sleep 30
fi
[ "$#" = 3 ] && [ "$3" = --legacy-runtime ] || exit 94
[ "$MLX_PROXY_PORT" = 11439 ] || exit 94
[ "$MLX_UPSTREAM_HOST:$MLX_UPSTREAM_PORT" = 127.0.0.1:8081 ] || exit 94
[ "$MLX_INHERIT_DEFAULTS" = 1 ] || exit 92
[ "$MLX_MODEL" = ternary-bonsai-2.5-27b ] || exit 93
if [ "$FIXTURE_NATIVE_BACKEND" = gguf ]; then
  [ "$MLX_UPSTREAM_MODEL" = ternary-bonsai-2.5-27b ] || exit 97
else
  [ "$MLX_UPSTREAM_MODEL" = "$BONSAI_DEMO_DIR/models/Ternary-Bonsai-2.5-27B-mlx-2bit" ] || exit 97
fi
printf '%s' "$CROUTER_LEGACY_NATIVE_BINDING" > "$FIXTURE_DIR/adapter-binding"
printf '%s\n' "$$" > "$FIXTURE_DIR/adapter-pid"
exec sleep 30
NOHUP
cat > "$TMP_DIR/claude" <<'CLAUDE'
#!/bin/sh
printf 'model=%s\n' "$ANTHROPIC_MODEL"
printf 'base=%s\n' "$ANTHROPIC_BASE_URL"
printf 'context=%s\n' "$CLAUDE_CODE_MAX_CONTEXT_TOKENS"
printf 'tiers=%s,%s,%s,%s\n' "$ANTHROPIC_DEFAULT_OPUS_MODEL" "$ANTHROPIC_DEFAULT_SONNET_MODEL" "$ANTHROPIC_DEFAULT_HAIKU_MODEL" "$CLAUDE_CODE_SUBAGENT_MODEL"
printf 'private=%s\n' "${FIXTURE_DIR-clean}"
CLAUDE
chmod +x "$TMP_DIR/bin/"* "$TMP_DIR/claude"
# The surviving model is the default, direct alias and saved selection.
plan_run() {
  HOME="$TMP_DIR/home" XDG_STATE_HOME="$TMP_DIR/state" CLAUDE_BIN="$TMP_DIR/claude" \
    FIXTURE_DIR="$TMP_DIR" \
    BONSAI_DEMO_DIR="$TMP_DIR/demo" PATH="$TMP_DIR/bin:$PATH" \
    "${TEST_SHELL:-sh}" "$REPO/bin/crouter" bonsai "$@"
}
plan_run --plan > "$TMP_DIR/default-plan.json"
plan_run --model bonsai --plan > "$TMP_DIR/alias-plan.json"
plan_run --model ternary-bonsai-2.5-27b --apply-only > "$TMP_DIR/saved"
plan_run --plan > "$TMP_DIR/saved-plan.json"
node - "$TMP_DIR/default-plan.json" "$TMP_DIR/alias-plan.json" "$TMP_DIR/saved-plan.json" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
for (const file of process.argv.slice(2)) {
  const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(plan.model, 'ternary-bonsai-2.5-27b');
  assert.equal(plan.contextTokens, 262144);
  assert.equal(plan.maxOutputTokens, null, 'Bonsai 2.5 should use the native output limit');
  assert.equal(plan.source.origin, 'http://127.0.0.1:11439');
}
NODE
[ "$(cat "$TMP_DIR/state/crouter/last-model-bonsai")" = ternary-bonsai-2.5-27b ]
[ "$(cat "$TMP_DIR/state/crouter/bonsai-context")" = 262144 ]
[ ! -e "$TMP_DIR/adapter-pid" ]
[ ! -e "$TMP_DIR/native-pid" ]
[ ! -e "$TMP_DIR/wrapper-checks" ]
launch_status=0
HOME="$TMP_DIR/home" XDG_STATE_HOME="$TMP_DIR/state" USER=crouter-fixture \
  FIXTURE_DIR="$TMP_DIR" FIXTURE_ADAPTER_OWNER="${FIXTURE_ADAPTER_OWNER:-spawned}" FIXTURE_OWNER="${FIXTURE_OWNER:-current}" FIXTURE_NATIVE_STATE="${FIXTURE_NATIVE_STATE:-compatible}" BONSAI_DEMO_DIR="$TMP_DIR/demo" CLAUDE_BIN="$TMP_DIR/claude" \
  FIXTURE_NATIVE_BACKEND="${FIXTURE_NATIVE_BACKEND:-mlx}" FIXTURE_MLX_SYMLINK="${FIXTURE_MLX_SYMLINK:-0}" FIXTURE_WRAPPER_PRESENT="${FIXTURE_WRAPPER_PRESENT:-0}" FIXTURE_IDENTITY="${FIXTURE_IDENTITY:-valid}" \
  PATH="$TMP_DIR/bin:$PATH" "${TEST_SHELL:-sh}" "$REPO/bin/crouter" \
  bonsai --model ternary-bonsai-2.5-27b --once > "$TMP_DIR/output" 2> "$TMP_DIR/error" || launch_status=$?
if [ "${FIXTURE_OWNER:-current}" != current ]; then
  [ "$launch_status" -ne 0 ]
  grep -Fq 'owned by this user' "$TMP_DIR/error"
  if [ "$FIXTURE_OWNER" = changed ]; then
    [ -s "$TMP_DIR/native-probes" ]
  else
    [ ! -e "$TMP_DIR/native-probes" ]
  fi
  [ ! -e "$TMP_DIR/adapter-pid" ]
  [ ! -e "$TMP_DIR/native-pid" ]
  printf 'ok    native listener owner check rejects %s without starting the adapter\n' "$FIXTURE_OWNER"
  exit 0
fi
if [ "${FIXTURE_IDENTITY:-valid}" != valid ]; then
  [ "$launch_status" -ne 0 ]
  grep -Fq 'cannot be verified as the selected Bonsai 2.5 model' "$TMP_DIR/error"
  [ ! -e "$TMP_DIR/adapter-pid" ]
  [ ! -e "$TMP_DIR/native-pid" ]
  printf 'ok    incompatible occupied Bonsai listener rejected without replacement (%s)\n' "$FIXTURE_IDENTITY"
  exit 0
fi
if [ "${FIXTURE_ADAPTER_OWNER:-spawned}" != spawned ]; then
  [ "$launch_status" -ne 0 ]
  grep -Fq 'failed to start and prove session ownership' "$TMP_DIR/error"
  if grep -Fq 'model=' "$TMP_DIR/output"; then exit 1; fi
  if [ "$FIXTURE_ADAPTER_OWNER" = changed ]; then
    [ -s "$TMP_DIR/adapter-probes" ]
  else
    [ ! -e "$TMP_DIR/adapter-probes" ]
  fi
  [ -s "$TMP_DIR/adapter-pid" ]
  if kill -0 "$(cat "$TMP_DIR/adapter-pid")" 2>/dev/null; then exit 1; fi
  printf 'ok    client launch refused when adapter ownership is %s\n' "$FIXTURE_ADAPTER_OWNER"
  exit 0
fi
if [ "$launch_status" -ne 0 ]; then
    cat "$TMP_DIR/error" >&2
    exit 1
fi
grep -Fxq 'model=ternary-bonsai-2.5-27b' "$TMP_DIR/output"
grep -Fxq 'base=http://127.0.0.1:11439' "$TMP_DIR/output"
grep -Fxq 'context=262144' "$TMP_DIR/output"
grep -Fxq 'tiers=ternary-bonsai-2.5-27b,ternary-bonsai-2.5-27b,ternary-bonsai-2.5-27b,ternary-bonsai-2.5-27b' "$TMP_DIR/output"
grep -Fxq 'private=clean' "$TMP_DIR/output"
[ -s "$TMP_DIR/adapter-pid" ]
! kill -0 "$(cat "$TMP_DIR/adapter-pid")" 2>/dev/null
if [ "${FIXTURE_NATIVE_STATE:-compatible}" = absent ]; then
  [ -s "$TMP_DIR/native-pid" ]
  ! kill -0 "$(cat "$TMP_DIR/native-pid")" 2>/dev/null
  if [ "${FIXTURE_WRAPPER_PRESENT:-0}" = 1 ]; then
    grep -Fxq "$TMP_DIR/demo/scripts/start_bonsai25_agent_server.sh" "$TMP_DIR/native-launcher"
  else
    grep -Fxq "$TMP_DIR/demo/scripts/start_mlx_server.sh" "$TMP_DIR/native-launcher"
  fi
else
  [ ! -e "$TMP_DIR/native-pid" ]
fi
if [ "${FIXTURE_NATIVE_BACKEND:-mlx}" = gguf ]; then
  [ -s "$TMP_DIR/wrapper-checks" ]
else
  [ ! -e "$TMP_DIR/wrapper-checks" ]
fi
printf 'ok    real Bonsai CLI starts after readonly planning, isolates env and cleans owned adapter\n'
