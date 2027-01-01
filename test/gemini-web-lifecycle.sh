#!/bin/sh
# No real HTTP, listening ports, keys, signals or launch agents.
set -eu
ROOT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT
HOME=$test_dir
LOG_DIR=$test_dir
export HOME LOG_DIR
unset GEMINI_GATEWAY_API_KEY
# Regression: gemini-web.sh must resolve script-relative helpers outside the checkout.
(cd "$test_dir" && env -i PATH="$PATH" HOME="$test_dir" "${TEST_SHELL:-sh}" -eu -c '. "$1"; command -v stop_owned_gateway_pid >/dev/null' "$ROOT_DIR/providers/gemini-web.sh" "$ROOT_DIR/lib/gemini-web-common.sh")

. "$ROOT_DIR/providers/gemini-web.sh"

# Record simulated signals only. The fake PID identifies no real process.
sent=
kill() {
  case $1 in
    -0) return 1 ;;
    *) sent="$*"; return 0 ;;
  esac
}
listener=234987
lsof() { printf '%s\n' "$listener"; }
claim() {
  GEMINI_WEB_GATEWAY_PID=234987
  GEMINI_WEB_GATEWAY_OWNED=1
  GEMINI_WEB_GATEWAY_PID_FILE=$test_dir/owned.pid
  printf '%s\n' "$GEMINI_WEB_GATEWAY_PID" > "$GEMINI_WEB_GATEWAY_PID_FILE"
}

claim
"$POST_STOP"
test "$sent" = '-TERM 234987'
test "$GEMINI_WEB_GATEWAY_OWNED" = 0
test ! -f "$test_dir/owned.pid"
sent=
"$POST_STOP"
test -z "$sent"

claim
listener=234988
"$POST_STOP"
test -z "$sent"
test "$GEMINI_WEB_GATEWAY_OWNED" = 0

# Simulate a launchd service winning the bind race. The incoming provider
# must never adopt a listener whose PID differs from its own child.
GEMINI_WEB_GATEWAY_BIN=/usr/bin/true
checks=0
gemini_web_gateway_running() {
  checks=$((checks + 1))
  [ "$checks" -gt 1 ]
}
"$PRE_START"
test "$GEMINI_WEB_GATEWAY_OWNED" = 0
test -z "$GEMINI_WEB_GATEWAY_PID"
"$POST_STOP"
test -z "$sent"
printf 'PASS Gemini Web lifecycle\n'
