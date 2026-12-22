#!/bin/sh
# Shared local runtime helpers for child-process reaping and MLX realpath model verification.

# Stop and reap a session-spawned background PID without failing under `set -eu`.
stop_reap_pid() {
  [ -n "${1:-}" ] || return 0
  case $1 in
    ''|[!0-9]*|0) return 0 ;;
  esac
  kill "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}

# Stop a session-owned gateway PID only if no different listener owns the port.
stop_owned_gateway_pid() {
  _pid=${1:-}
  _port=${2:-}
  _label=${3:-gateway}
  _poll_max=${4:-20}
  _poll_sleep=${5:-0.25}
  _do_wait=${6:-0}
  [ -n "$_pid" ] || return 0
  case $_pid in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ -n "$_port" ] && command -v lsof >/dev/null 2>&1; then
    _listener_pid=$(lsof -t -a -iTCP:"$_port" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)
    if [ -n "$_listener_pid" ] && [ "$_listener_pid" != "$_pid" ]; then
      printf '%s ownership changed; leaving PID %s running.\n' "$_label" "$_listener_pid" >&2
      return 2
    fi
  fi
  kill -TERM "$_pid" 2>/dev/null || true
  _i=0
  while [ "$_i" -lt "$_poll_max" ]; do
    kill -0 "$_pid" 2>/dev/null || break
    sleep "$_poll_sleep"
    _i=$((_i + 1))
  done
  if kill -0 "$_pid" 2>/dev/null; then
    if [ -n "$_port" ] && command -v lsof >/dev/null 2>&1; then
      _listener_pid=$(lsof -t -a -iTCP:"$_port" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)
      if [ -n "$_listener_pid" ] && [ "$_listener_pid" != "$_pid" ]; then
        printf '%s ownership changed before SIGKILL; leaving PID %s running.\n' "$_label" "$_listener_pid" >&2
        return 2
      fi
    fi
    kill -KILL "$_pid" 2>/dev/null || true
    printf 'Force-killed %s (PID %s).\n' "$_label" "$_pid"
  else
    printf 'Stopped %s (PID %s).\n' "$_label" "$_pid"
  fi
  if [ "$_do_wait" = 1 ]; then
    wait "$_pid" 2>/dev/null || true
  fi
  return 0
}

# Verify an MLX server's `/health` + `/v1/models` responses resolve to the exact
# expected model directory via `fs.realpathSync` and print the advertised model ID.
verify_mlx_native_model() {
  node -e '
    const fs = require("fs");
    try {
      const expected = fs.realpathSync(process.argv[1]);
      const health = JSON.parse(process.argv[2]);
      const models = JSON.parse(process.argv[3]);
      if (health.status !== "healthy" || health.model_ready === false ||
          fs.realpathSync(health.loaded_model) !== expected) process.exit(1);
      const match = models.data?.find(row => {
        try { return fs.realpathSync(row.id) === expected; } catch { return false; }
      });
      if (!match) process.exit(1);
      process.stdout.write(match.id);
    } catch { process.exit(1); }
  ' "$1" "$2" "$3"
}
