#!/bin/sh
# Offline regressions for decoupled credential resolution, unset-USER safety,
# standalone key-mgmt helpers, and local proxy error/stream primitives.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${NODE_BIN:-$(command -v node)}
TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-refactor)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

"${NODE_BIN:-node}" --test "$ROOT_DIR/test/refactor-decoupling.test.js"

# 1. Standalone key-mgmt helpers remain usable without sourcing auth.sh.
(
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
)
printf 'ok    standalone key-mgmt helpers work without auth.sh\n'

# 2. Shared keypool token collector enforces strict direct checks vs permissive unified route builds.
(
  PROVIDER_NAME=demo-pool
  AUTH_MODE=keypool
  BASE_URL=https://api.example/anthropic
  PLUS_URL=https://plus.example/anthropic
  PLUS_KEYS="plus-1 plus-missing"
  AUTH_KEYS="main-1 main-missing"
  die() { printf 'ERR:%s\n' "$*" >&2; exit 1; }
  . "$ROOT_DIR/lib/auth.sh"
  kc_get() {
    case $1 in
      plus-1) printf 'tok-plus-1' ;;
      main-1) printf 'tok-main-1' ;;
      *) return 1 ;;
    esac
  }
  resolve_keypool_tokens 1
  [ "$_plus_pool" = "tok-plus-1" ]
  [ "$_main_pool" = "tok-main-1" ]
  [ "$_KEYPOOL_COUNT" -eq 2 ]
  if (resolve_keypool_tokens 0) 2>/dev/null; then
    printf 'FAIL  strict resolve_keypool_tokens accepted a missing keychain item\n' >&2
    exit 1
  fi
)
printf 'ok    shared resolve_keypool_tokens handles strict and permissive modes\n'

# 3. Unset USER under set -u works across add, list keys, doctor, remove and all --check.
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

printf 'or-test-secret\n' | run_unset_user add openrouter --stdin >/dev/null
[ "$(cat "$KC_DIR/openrouter-api-key")" = "or-test-secret" ]
run_unset_user list keys openrouter | grep -q 'keychain:openrouter-api-key in Keychain'
_all_check=$(run_unset_user all --check)
printf '%s\n' "$_all_check" | grep -q 'openrouter:'
printf '%s\n' "$_all_check" | grep -q 'http://127.0.0.1:11438'
printf '%s\n' "$_all_check" | grep -q 'http://127.0.0.1:11439'
run_unset_user remove openrouter -y >/dev/null
[ ! -e "$KC_DIR/openrouter-api-key" ]
printf 'ok    unset USER works across add/list/remove/all --check and preserves Bonsai 11438/11439 split\n'
