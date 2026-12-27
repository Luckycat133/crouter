#!/bin/sh
set -eu

REPO_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# shellcheck source=../lib/gemini-web-common.sh
. "$REPO_ROOT/lib/gemini-web-common.sh"

assert_eq() {
  actual=$1
  expected=$2
  label=$3
  if [ "$actual" != "$expected" ]; then
    printf 'FAIL %s: expected=%s actual=%s\n' "$label" "$expected" "$actual" >&2
    exit 1
  fi
}

run_case() {
  label=$1
  key_val=$2
  expected_token=$3
  ROOT_DIR="$REPO_ROOT"
  export ROOT_DIR
  if [ -n "$key_val" ]; then
    GEMINI_GATEWAY_API_KEY="$key_val"
    export GEMINI_GATEWAY_API_KEY
  else
    unset GEMINI_GATEWAY_API_KEY || true
  fi
  # Source provider in a subshell with stubbed gateway helpers.
  actual_token=$(
    gemini_web_base_url() { printf 'http://127.0.0.1:4100'; }
    gemini_web_ensure_gateway() { :; }
    gemini_web_stop_gateway() { :; }
    . "$REPO_ROOT/providers/gemini-web.sh"
    printf '%s\n' "$EXTRA_ENV" | awk -F= '/^ANTHROPIC_AUTH_TOKEN=/{print substr($0, index($0, "=")+1); exit}'
  )
  assert_eq "$actual_token" "$expected_token" "$label"
}

run_case 'unset key falls back to gemini-web' '' 'gemini-web'
run_case 'non-empty key passes through' 'gw-test-key-123' 'gw-test-key-123'
run_case 'whitespace key falls back to gemini-web' 'bad key' 'gemini-web'

# Regression: sourcing lib/gemini-web-common.sh in a fresh /bin/sh subshell
# without pre-sourcing local-runtime.sh or setting ROOT_DIR/LIB_DIR must
# define stop_owned_gateway_pid and allow gemini_web_stop_gateway to stop
# an owned dummy PID cleanly.
(cd "$REPO_ROOT" && /bin/sh -c '
  set -eu
  unset ROOT_DIR LIB_DIR || true
  . "./lib/gemini-web-common.sh"
  command -v stop_owned_gateway_pid >/dev/null 2>&1
  sleep 30 &
  _dummy_pid=$!
  _pid_file=$(mktemp)
  printf "%s\n" "$_dummy_pid" > "$_pid_file"
  GEMINI_WEB_GATEWAY_OWNED=1
  GEMINI_WEB_GATEWAY_PID="$_dummy_pid"
  GEMINI_WEB_GATEWAY_PID_FILE="$_pid_file"
  GEMINI_WEB_API_PORT=65534
  gemini_web_stop_gateway
  if kill -0 "$_dummy_pid" 2>/dev/null; then
    kill -9 "$_dummy_pid" 2>/dev/null || true
    printf "FAIL dummy gateway pid still alive\n" >&2
    exit 1
  fi
  [ ! -e "$_pid_file" ]
  [ "$GEMINI_WEB_GATEWAY_OWNED" -eq 0 ]
') || {
  printf 'FAIL gemini-web stop gateway regression\n' >&2
  exit 1
}

printf 'PASS gemini-web auth token env tests\n'
