#!/bin/sh
# Gateway ownership uses fake network, launches and signals only.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-gemini-lifecycle)
trap 'rm -rf "$TEST_DIR"' EXIT INT TERM
TEST_SHELL=${TEST_SHELL:-sh}
CROUTER_LIFECYCLE_SLEEP=$(command -v sleep)
export CROUTER_LIFECYCLE_SLEEP
mkdir -p "$TEST_DIR/bin"

cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/bin/sh
set -eu
_waits=0
pause_for_peer() {
  _waits=$((_waits + 1))
  [ "$_waits" -lt 500 ] || exit 88
  "$CROUTER_LIFECYCLE_SLEEP" 0.01
}
if [ "$SCENARIO" = healthy ]; then
  printf '%s\n' '{"service":"gemini-web-api"}'
  exit 0
fi
if [ ! -e "$CASE_DIR/health-$SESSION" ]; then
  : > "$CASE_DIR/health-$SESSION"
  exit 28
fi
[ "$SCENARIO" != never-healthy ] || exit 28
case $SCENARIO in
  own|race)
    while [ ! -s "$CASE_DIR/starts" ]; do pause_for_peer; done ;;
  concurrent)
    while [ ! -s "$CASE_DIR/starts" ] || [ "$(wc -l < "$CASE_DIR/starts")" -lt 2 ]; do pause_for_peer; done ;;
esac
printf '%s\n' '{"service":"gemini-web-api"}'
EOF

cat > "$TEST_DIR/bin/lsof" <<'EOF'
#!/bin/sh
set -eu
_waits=0
pause_for_peer() {
  _waits=$((_waits + 1))
  [ "$_waits" -lt 500 ] || exit 88
  "$CROUTER_LIFECYCLE_SLEEP" 0.01
}
printf '%s\n' "$SESSION" >> "$CASE_DIR/lsof-calls"
case $SCENARIO in
  existing|never-healthy) printf '%s\n' 424242 ;;
  healthy) exit 90 ;;
  own|race)
    if [ ! -e "$CASE_DIR/preflight-$SESSION" ]; then
      : > "$CASE_DIR/preflight-$SESSION"
    elif [ "$SCENARIO" = race ]; then
      printf '%s\n' 424242
    else
      cat "$CASE_DIR/winner"
    fi ;;
  concurrent)
    if [ ! -e "$CASE_DIR/preflight-$SESSION" ]; then
      : > "$CASE_DIR/preflight-$SESSION"
      while [ ! -e "$CASE_DIR/preflight-a" ] || [ ! -e "$CASE_DIR/preflight-b" ]; do pause_for_peer; done
    else
      cat "$CASE_DIR/winner"
    fi ;;
esac
EOF

cat > "$TEST_DIR/bin/nohup" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' "$$" >> "$CASE_DIR/starts"
(set -C; printf '%s\n' "$$" > "$CASE_DIR/winner") 2>/dev/null || true
exit 1
EOF

cat > "$TEST_DIR/bin/sleep" <<'EOF'
#!/bin/sh
exit 0
EOF

cat > "$TEST_DIR/bin/gemini-web-cli" <<'EOF'
#!/bin/sh
echo 'FAIL: the fake nohup must never execute a gateway' >&2
exit 99
EOF
chmod +x "$TEST_DIR/bin/"*

cat > "$TEST_DIR/session.sh" <<'EOF'
#!/bin/sh
set -eu
kill() {
  case $1 in
    -0)
      grep -Fxq "$2" "$CASE_DIR/starts" 2>/dev/null && [ ! -e "$CASE_DIR/stopped-$2" ] ;;
    -TERM|-KILL)
      printf '%s\n' "$1 $2" >> "$CASE_DIR/signals"
      : > "$CASE_DIR/stopped-$2" ;;
    *) echo 'FAIL: unexpected signal form' >&2; return 99 ;;
  esac
}
. "$ROOT_DIR/lib/gemini-web-common.sh"
if gemini_web_ensure_gateway; then
  printf '%s\n' "$GEMINI_WEB_GATEWAY_OWNED" > "$CASE_DIR/owned-$SESSION"
  printf '%s\n' "$GEMINI_WEB_GATEWAY_PID" > "$CASE_DIR/pid-$SESSION"
  printf '%s\n' "$GEMINI_WEB_GATEWAY_PID_FILE" > "$CASE_DIR/file-$SESSION"
  if [ "$GEMINI_WEB_GATEWAY_OWNED" = 1 ]; then
    [ "$(cat "$GEMINI_WEB_GATEWAY_PID_FILE")" = "$GEMINI_WEB_GATEWAY_PID" ]
  fi
  gemini_web_stop_gateway
  gemini_web_stop_gateway
else
  [ "$SCENARIO" = never-healthy ] || exit 80
  printf '%s\n' "$GEMINI_WEB_GATEWAY_OWNED" > "$CASE_DIR/owned-$SESSION"
  gemini_web_stop_gateway
fi
EOF

export ROOT_DIR
PATH="$TEST_DIR/bin:$PATH"
GEMINI_WEB_CLI_BIN="$TEST_DIR/bin/gemini-web-cli"
export PATH GEMINI_WEB_CLI_BIN

run_case() {
  SCENARIO=$1
  CASE_DIR="$TEST_DIR/$SCENARIO"
  LOG_DIR="$CASE_DIR/logs"
  SESSION=a
  export SCENARIO CASE_DIR LOG_DIR SESSION
  mkdir -p "$LOG_DIR"
  printf '%s\n' shared-legacy-marker > "$LOG_DIR/gemini-web-api-18090.pid"
  "$TEST_SHELL" "$TEST_DIR/session.sh"
  [ "$(cat "$LOG_DIR/gemini-web-api-18090.pid")" = shared-legacy-marker ]
  [ -z "$(find "$LOG_DIR" -name 'gemini-web-api-18090.*' ! -name '*.pid' -print)" ]
}

run_case healthy
[ "$(cat "$CASE_DIR/owned-a")" = 0 ]
[ ! -e "$CASE_DIR/starts" ] && [ ! -e "$CASE_DIR/signals" ] && [ ! -e "$CASE_DIR/lsof-calls" ]
printf 'ok    healthy pre-existing gateway remains unowned\n'

run_case existing
[ "$(cat "$CASE_DIR/owned-a")" = 0 ]
[ ! -e "$CASE_DIR/starts" ] && [ ! -e "$CASE_DIR/signals" ]
printf 'ok    existing listener recovers after a health timeout without launch or signals\n'

run_case never-healthy
[ "$(cat "$CASE_DIR/owned-a")" = 0 ]
[ ! -e "$CASE_DIR/starts" ] && [ ! -e "$CASE_DIR/signals" ]
printf 'ok    unhealthy existing listener is left running\n'

run_case race
[ "$(cat "$CASE_DIR/owned-a")" = 0 ]
[ -s "$CASE_DIR/starts" ] && [ ! -e "$CASE_DIR/signals" ]
printf 'ok    another listener winning a startup race is never adopted\n'

run_case own
[ "$(cat "$CASE_DIR/owned-a")" = 1 ]
_own_pid=$(cat "$CASE_DIR/pid-a")
[ "$(cat "$CASE_DIR/signals")" = "-TERM $_own_pid" ]
printf 'ok    own captured PID is stopped once and its unique handoff is removed\n'

SCENARIO=concurrent
CASE_DIR="$TEST_DIR/concurrent"
LOG_DIR="$CASE_DIR/logs"
export SCENARIO CASE_DIR LOG_DIR
mkdir -p "$LOG_DIR"
printf '%s\n' shared-legacy-marker > "$LOG_DIR/gemini-web-api-18090.pid"
SESSION=a "$TEST_SHELL" "$TEST_DIR/session.sh" > "$CASE_DIR/a.out" 2>&1 &
_a=$!
SESSION=b "$TEST_SHELL" "$TEST_DIR/session.sh" > "$CASE_DIR/b.out" 2>&1 &
_b=$!
wait "$_a"
wait "$_b"
[ "$(( $(cat "$CASE_DIR/owned-a") + $(cat "$CASE_DIR/owned-b") ))" -eq 1 ]
[ "$(wc -l < "$CASE_DIR/starts")" -eq 2 ]
[ "$(cat "$CASE_DIR/signals")" = "-TERM $(cat "$CASE_DIR/winner")" ]
[ "$(cat "$LOG_DIR/gemini-web-api-18090.pid")" = shared-legacy-marker ]
[ -z "$(find "$LOG_DIR" -name 'gemini-web-api-18090.*' ! -name '*.pid' -print)" ]
printf 'ok    concurrent starters retain exactly one captured-PID owner\n'
