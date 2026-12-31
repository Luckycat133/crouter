#!/bin/sh
# Offline regressions for Round 1 + Round 2 decoupled modules, POSIX sh/dash
# `set -eu` boundaries, standalone keychain-io/auth safety, and child reaping.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node)}
TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-refactor)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

"${NODE_BIN:-node}" --test "$ROOT_DIR/test/refactor-decoupling.test.js" "$ROOT_DIR/test/refactor-decoupling-proxies.test.js"

# 1. Standalone key-mgmt + keychain-io work under `set -eu` without auth.sh, LIB_DIR, or NODE_BIN.
(
  unset LIB_DIR
  AUTH_MODE=surfaces
  die() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
  info() { :; }
  . "$ROOT_DIR/lib/key-mgmt.sh"
  export DEMO_STANDALONE_ENV=present
  _out=$(_print_env_key_status "env:DEMO_STANDALONE_ENV" DEMO_STANDALONE_ENV)
  [ "$_out" = "  - env:DEMO_STANDALONE_ENV set" ]
  unset DEMO_STANDALONE_ENV
  export DEMO_FALLBACK_ENV=fallback-ok
  _out2=$(_print_env_key_status "default account: env:DEMO_STANDALONE_ENV" DEMO_STANDALONE_ENV DEMO_FALLBACK_ENV)
  [ "$_out2" = "  - default account: env:DEMO_STANDALONE_ENV set" ]

  # `_keychain_delete` invoked directly under `set -eu` must treat missing Keychain item (rc 44) as success.
  security() { return 44; }
  _keychain_delete missing-service-under-set-eu
)
printf 'ok    standalone key-mgmt & keychain-io succeed under set -eu\n'

# 2. Shared keypool token collector and standalone kc_get/kc_has work under `set -eu` with unset ROOT_DIR/LIB_DIR.
(
  _auth_file="$ROOT_DIR/lib/auth.sh"
  unset ROOT_DIR LIB_DIR
  PROVIDER_NAME=demo-pool
  AUTH_MODE=keypool
  BASE_URL=https://api.example/anthropic
  PLUS_URL=https://plus.example/anthropic
  PLUS_KEYS="plus-1 plus-missing"
  AUTH_KEYS="main-1 main-missing"
  die() { printf 'ERR:%s\n' "$*" >&2; exit 1; }
  . "$_auth_file"
  security() { return 44; }
  if kc_has nonexistent-item; then
    printf 'FAIL  kc_has succeeded on missing item\n' >&2
    exit 1
  fi
  kc_get() {
    case $1 in
      plus-1) printf 'tok-plus-1' ;;
      main-1) printf 'tok-main-1' ;;
      *) return 1 ;;
    esac
  }
  _plus_pool= _main_pool= _KEYPOOL_COUNT=0
  resolve_keypool_tokens 1
  [ "$_plus_pool" = "tok-plus-1" ]
  [ "$_main_pool" = "tok-main-1" ]
  [ "$_KEYPOOL_COUNT" -eq 2 ]
  if (resolve_keypool_tokens 0) 2>/dev/null; then
    printf 'FAIL  strict resolve_keypool_tokens accepted a missing keychain item\n' >&2
    exit 1
  fi
)
printf 'ok    auth.sh kc_get/kc_has and resolve_keypool_tokens are set -eu safe\n'

# 3. Antigravity stop hook and failed local proxy startups leave zero orphan processes under `set -eu`.
(
  . "$ROOT_DIR/lib/antigravity-common.sh"
  sleep 0.01 &
  _exited_pid=$!
  wait "$_exited_pid" 2>/dev/null || true
  ANTIGRAVITY_GATEWAY_OWNED=1
  ANTIGRAVITY_GATEWAY_PID=$_exited_pid
  lsof() { return 1; }
  antigravity_stop_gateway >/dev/null
  [ "$ANTIGRAVITY_GATEWAY_OWNED" = 0 ]
  [ -z "$ANTIGRAVITY_GATEWAY_PID" ]
)
(
  SPAWNED_PID_FILE="$TMP_DIR/orphan-mlx.pid"
  MOCK_BIN="$TMP_DIR/mock-bin"
  mkdir -p "$MOCK_BIN"
  cat > "$MOCK_BIN/curl" <<'EOF'
#!/bin/sh
for _u do :; done
case $_u in
  http://127.0.0.1:11434) exit 0 ;;
  */health) exit 7 ;;
  *) exit 1 ;;
esac
EOF
  cat > "$MOCK_BIN/nohup" <<'EOF'
#!/bin/sh
printf '%s\n' "$$" > "$SPAWNED_PID_FILE"
exec sleep 30
EOF
  chmod +x "$MOCK_BIN/curl" "$MOCK_BIN/nohup"
  export SPAWNED_PID_FILE
  if (
    PATH="$MOCK_BIN:$PATH"
    die() { exit 1; }
    . "$ROOT_DIR/providers/ollama.sh"
    _main_model=inkling-2-mini:latest
    ollama_model_plan inkling-2-mini:latest
    eval "$PRE_START"
  ) 2>/dev/null; then
    printf 'FAIL  broken Ollama heartbeat health probe succeeded unexpectedly\n' >&2
    exit 1
  fi
  [ -s "$SPAWNED_PID_FILE" ]
  _orphan_pid=$(cat "$SPAWNED_PID_FILE")
  if kill -0 "$_orphan_pid" 2>/dev/null; then
    kill -9 "$_orphan_pid" 2>/dev/null || true
    printf 'FAIL  failed PRE_START left orphan proxy PID %s running\n' "$_orphan_pid" >&2
    exit 1
  fi
)
printf 'ok    antigravity_stop_gateway and failed PRE_START reap background children cleanly\n'

# 4. Unset USER under set -u works across add, list keys, remove and all --check while preserving Bonsai 11439 route.
FAKE_ROOT="$TMP_DIR/repo"
FAKE_BIN="$TMP_DIR/bin"
KC_DIR="$TMP_DIR/kc"
mkdir -p "$FAKE_ROOT/bin" "$FAKE_ROOT/lib" "$FAKE_ROOT/providers" "$FAKE_BIN" "$KC_DIR"
cp "$ROOT_DIR/bin/crouter" "$ROOT_DIR/bin/gateway" "$ROOT_DIR/bin/keypool-proxy" "$FAKE_ROOT/bin/"
cp "$ROOT_DIR/lib/"*.sh "$ROOT_DIR/lib/"*.js "$ROOT_DIR/lib/"*.mjs "$FAKE_ROOT/lib/"
cp "$ROOT_DIR/providers/openrouter.sh" "$ROOT_DIR/providers/bonsai.sh" "$FAKE_ROOT/providers/"
cp "$ROOT_DIR/VERSION" "$FAKE_ROOT/VERSION"

cat > "$FAKE_BIN/security" <<'EOF'
#!/bin/sh
_acct= _svc= _want_secret=0
case $1 in
  find-generic-password)
    shift
    while [ $# -gt 0 ]; do
      case $1 in
        -a) _acct=$2; shift 2 ;;
        -s) _svc=$2; shift 2 ;;
        -w) _want_secret=1; shift ;;
        *) shift ;;
      esac
    done
    [ -n "$_acct" ] || exit 91
    [ -f "$KC_DIR/$_svc" ] || exit 44
    [ "$_want_secret" -eq 0 ] || cat "$KC_DIR/$_svc"
    ;;
  add-generic-password)
    shift
    while [ $# -gt 0 ]; do
      case $1 in
        -U) shift ;;
        -a) _acct=$2; shift 2 ;;
        -s) _svc=$2; shift 2 ;;
        -w)
          shift
          printf 'password data for new item: '
          IFS= read -r _val || exit 92
          printf 'retype password for new item: '
          IFS= read -r _val2 || exit 93
          [ "$_val" = "$_val2" ] || exit 94
          ;;
        *) shift ;;
      esac
    done
    [ -n "$_acct" ] || exit 95
    printf '%s' "$_val" > "$KC_DIR/$_svc"
    ;;
  delete-generic-password)
    shift
    while [ $# -gt 0 ]; do
      case $1 in
        -a) _acct=$2; shift 2 ;;
        -s) _svc=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    [ -n "$_acct" ] || exit 96
    rm -f "$KC_DIR/$_svc"
    ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$FAKE_BIN/security"

run_unset_user() {
  env -u USER PATH="$FAKE_BIN:$PATH" KC_DIR="$KC_DIR" TMPDIR="$TMP_DIR" \
    STATE_DIR="$TMP_DIR/state" XDG_STATE_HOME="$TMP_DIR/xdg" \
    CLAUDE_BIN=/bin/true NODE_BIN="$NODE_BIN" \
    "$FAKE_ROOT/bin/crouter" "$@"
}

printf '%s\n' '-or-test-secret' | run_unset_user add openrouter --stdin >/dev/null
[ "$(cat "$KC_DIR/openrouter-api-key")" = "-or-test-secret" ]
run_unset_user list keys openrouter | grep -q 'keychain:openrouter-api-key in Keychain'
_all_check=$(run_unset_user all --check)
printf '%s\n' "$_all_check" | grep -q 'openrouter:'
printf '%s\n' "$_all_check" | grep -q 'http://127.0.0.1:11439'
run_unset_user remove openrouter -y >/dev/null
[ ! -e "$KC_DIR/openrouter-api-key" ]
printf 'ok    unset USER and leading-dash secrets work across add/list/remove/all --check\n'

# 5. _launch_keypool_proxy handles multi-chunk startup output and partial port writes without offset drift.
(
  CHUNK_BIN="$TMP_DIR/chunk-bin"
  mkdir -p "$CHUNK_BIN"
  cat > "$CHUNK_BIN/keypool-proxy" <<'EOF'
const fs = require('fs');
fs.writeSync(1, 'warmup log line\n');
setTimeout(() => {
  fs.writeSync(1, 'KEYPOOL_LISTENING_PORT=43');
  setTimeout(() => {
    fs.writeSync(1, '210\ntrailing partial');
    setTimeout(() => process.exit(0), 3000);
  }, 150);
}, 150);
EOF
  LIB_DIR="$ROOT_DIR/lib"
  BIN_DIR="$CHUNK_BIN"
  TMPDIR="$TMP_DIR"
  export TMPDIR
  die() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
  . "$ROOT_DIR/lib/auth.sh"
  _launch_keypool_proxy '[{}]'
  _got_url=$KEYPOOL_URL
  _got_pid=$KEYPOOL_PID
  kill "$_got_pid" 2>/dev/null || true
  wait "$_got_pid" 2>/dev/null || true
  [ "$_got_url" = "http://127.0.0.1:43210" ]
)
printf 'ok    _launch_keypool_proxy rejects partial port bytes and tracks multi-chunk offsets accurately\n'

# 6. Non-macOS missing security(1) reports rc 127 cleanly and _registry_remove leaves zero temp artifacts.
(
  NO_SEC_BIN="$TMP_DIR/no-sec-bin"
  REG_STATE="$TMP_DIR/reg-state"
  mkdir -p "$NO_SEC_BIN" "$REG_STATE"
  for _tool in id dirname mkdir chmod awk rm mv mktemp cat grep sed tr wc; do
    _tp=$(command -v "$_tool" 2>/dev/null || true)
    if [ -n "$_tp" ]; then
      ln -sf "$_tp" "$NO_SEC_BIN/$_tool"
    fi
  done
  cat > "$NO_SEC_BIN/expect" <<'EOF'
#!/bin/sh
exit 0
EOF
  chmod +x "$NO_SEC_BIN/expect"
  PATH="$NO_SEC_BIN"
  export PATH
  die() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
  . "$ROOT_DIR/lib/keychain-io.sh"
  provider_registry_file() { printf '%s/%s.tsv' "$REG_STATE" "$1"; }
  _put_rc=0
  _put_err=$(_keychain_put demo-svc demo-secret 2>&1) || _put_rc=$?
  [ "$_put_rc" -eq 127 ]
  case $_put_err in
    *"security(1) not found"*) ;;
    *) printf 'FAIL  unexpected _keychain_put stderr: %s\n' "$_put_err" >&2; exit 1 ;;
  esac
  LIB_DIR="$ROOT_DIR/lib"
  _registry_add demo plan svc-a
  _registry_add demo api svc-b
  _registry_remove demo plan svc-a
  [ "$(cat "$REG_STATE/demo.tsv")" = "$(printf 'api\tsvc-b')" ]
  for_tmpf_ok=1
  for _tmpf in "$REG_STATE"/.credential-*; do
    [ ! -e "$_tmpf" ]
  done
)
printf 'ok    non-macOS missing security(1) returns 127 cleanly and _registry_remove uses atomic mktemp\n'

# 7. lib/auth-pool.sh and lib/migration-store.js are present and wired into refactor checks.
[ -s "$ROOT_DIR/lib/auth-pool.sh" ]
[ -s "$ROOT_DIR/lib/migration-store.js" ]
"${NODE_BIN:-node}" -e "const { createMigrationStore } = require('$ROOT_DIR/lib/migration-store.js'); if (typeof createMigrationStore !== 'function') process.exit(1);"
printf 'ok    auth-pool.sh and migration-store.js contracts verified\n'
