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
printf 'PASS gemini-web auth token env tests\n'
