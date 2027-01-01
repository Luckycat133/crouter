#!/bin/sh
# Shared helpers for the local Gemini Web HTTP gateway provider.

_gemini_web_runtime_dir=${LIB_DIR:-${ROOT_DIR:-${REPO_ROOT:-.}}/lib}
if [ ! -f "$_gemini_web_runtime_dir/local-runtime.sh" ]; then
  _gemini_web_script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || pwd)
  if [ -f "$_gemini_web_script_dir/local-runtime.sh" ]; then
    _gemini_web_runtime_dir="$_gemini_web_script_dir"
  elif [ -f "$_gemini_web_script_dir/../lib/local-runtime.sh" ]; then
    _gemini_web_runtime_dir="$_gemini_web_script_dir/../lib"
  elif [ -f "./lib/local-runtime.sh" ]; then
    _gemini_web_runtime_dir="./lib"
  fi
fi
# shellcheck source=lib/local-runtime.sh
. "$_gemini_web_runtime_dir/local-runtime.sh"

gemini_web_port() {
  _port=${GEMINI_WEB_API_PORT:-18090}
  case $_port in
    ''|0*|*[!0-9]*|??????*) _port=18090 ;;
  esac
  if [ "$_port" -le 0 ] || [ "$_port" -gt 65535 ]; then
    _port=18090
  fi
  printf '%s' "$_port"
}

gemini_web_base_url() { printf 'http://127.0.0.1:%s' "$(gemini_web_port)"; }

gemini_web_gateway_bin() {
  if [ -n "${GEMINI_WEB_GATEWAY_BIN:-}" ] && [ -x "$GEMINI_WEB_GATEWAY_BIN" ]; then
    printf '%s' "$GEMINI_WEB_GATEWAY_BIN"
  elif [ -x "${HOME:-}/.local/bin/gemini-web-gateway" ]; then
    printf '%s' "${HOME}/.local/bin/gemini-web-gateway"
  else
    command -v gemini-web-gateway 2>/dev/null || true
  fi
}

gemini_web_cli_bin() {
  if [ -n "${GEMINI_WEB_CLI_BIN:-}" ] && [ -x "$GEMINI_WEB_CLI_BIN" ]; then
    printf '%s' "$GEMINI_WEB_CLI_BIN"
  elif [ -x "${HOME:-}/.local/bin/gemini-web-cli" ]; then
    printf '%s' "${HOME}/.local/bin/gemini-web-cli"
  else
    command -v gemini-web-cli 2>/dev/null || true
  fi
}

gemini_web_gateway_running() {
  curl -fsS --max-time 2 "$(gemini_web_base_url)/health" 2>/dev/null | grep -Eq '"service"[[:space:]]*:[[:space:]]*"gemini-web-api"'
}

gemini_web_ensure_gateway() {
  if gemini_web_gateway_running; then
    if [ "${GEMINI_WEB_GATEWAY_OWNED:-0}" != 1 ]; then
      GEMINI_WEB_GATEWAY_OWNED=0
      GEMINI_WEB_GATEWAY_PID=""
      GEMINI_WEB_GATEWAY_PID_FILE=""
    fi
    return 0
  fi

  GEMINI_WEB_GATEWAY_OWNED=0
  GEMINI_WEB_GATEWAY_PID=""
  GEMINI_WEB_GATEWAY_PID_FILE=""

  _gw=$(gemini_web_gateway_bin)
  _cli=""
  if [ -z "$_gw" ] || [ ! -x "$_gw" ]; then
    _gw=""
    _cli=$(gemini_web_cli_bin)
    [ -n "$_cli" ] && [ -x "$_cli" ] || {
      echo "gemini-web-gateway not found; install gemini-web-gateway first or set GEMINI_WEB_GATEWAY_BIN" >&2
      return 1
    }
  fi

  _log_dir=${LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/logs}
  mkdir -p "$_log_dir"
  _port=$(gemini_web_port)
  # A parallel launch must not replace our child's recorded PID.
  _pid_file=$(mktemp "$_log_dir/gemini-web-api-$_port.pid.XXXXXX") || return 1
  echo "Starting Gemini Web API gateway on 127.0.0.1:$_port ..."
  # Launch in a detached subshell so the parent shell's job table never owns it
  # and does not emit "Terminated: 15" when POST_STOP stops it.
  (
    if [ -n "$_gw" ]; then
      nohup env \
        GEMINI_BROWSER_AUTO_LOAD="${GEMINI_BROWSER_AUTO_LOAD:-true}" \
        GEMINI_AUTO_REFRESH="false" \
        GEMINI_COOKIE_PATH="${GEMINI_COOKIE_PATH:-$HOME/.local/state/gemini-web-mcp/cookies}" \
        GEMINI_OPERATION_DB_PATH="${GEMINI_OPERATION_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/operations.sqlite3}" \
        GEMINI_CLEANUP_DB_PATH="${GEMINI_CLEANUP_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/cleanup.sqlite3}" \
        GEMINI_CHAT_RETENTION_SECONDS="${GEMINI_CHAT_RETENTION_SECONDS:-0}" \
        "$_gw" --host 127.0.0.1 --port "$_port" --log-level warning \
        </dev/null >> "$_log_dir/gemini-web-api.log" 2>&1 &
    else
      nohup env \
        GEMINI_BROWSER_AUTO_LOAD="${GEMINI_BROWSER_AUTO_LOAD:-true}" \
        GEMINI_AUTO_REFRESH="false" \
        GEMINI_COOKIE_PATH="${GEMINI_COOKIE_PATH:-$HOME/.local/state/gemini-web-mcp/cookies}" \
        GEMINI_OPERATION_DB_PATH="${GEMINI_OPERATION_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/operations.sqlite3}" \
        GEMINI_CLEANUP_DB_PATH="${GEMINI_CLEANUP_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/cleanup.sqlite3}" \
        GEMINI_CHAT_RETENTION_SECONDS="${GEMINI_CHAT_RETENTION_SECONDS:-0}" \
        "$_cli" serve --host 127.0.0.1 --port "$_port" --log-level warning \
        </dev/null >> "$_log_dir/gemini-web-api.log" 2>&1 &
    fi
    printf '%s\n' "$!" > "$_pid_file"
  )
  [ -s "$_pid_file" ] && IFS= read -r GEMINI_WEB_GATEWAY_PID < "$_pid_file" || true
  GEMINI_WEB_GATEWAY_PID_FILE=$_pid_file

  _i=0
  while [ "$_i" -lt 40 ]; do
    if gemini_web_gateway_running; then
      if command -v lsof >/dev/null 2>&1; then
        _listener_pid=$(lsof -t -a -iTCP:"$_port" -sTCP:LISTEN 2>/dev/null | head -n 1)
        if [ -n "$_listener_pid" ] && [ "$_listener_pid" != "$GEMINI_WEB_GATEWAY_PID" ]; then
          # A shared service may have become healthy during startup. Reuse
          # the endpoint without transferring ownership of its process.
          rm -f "$_pid_file"
          GEMINI_WEB_GATEWAY_PID=""
          GEMINI_WEB_GATEWAY_PID_FILE=""
          return 0
        fi
      fi
      GEMINI_WEB_GATEWAY_OWNED=1
      echo "Gemini Web API gateway is up."
      return 0
    fi
    sleep 0.25
    _i=$((_i + 1))
  done
  [ -n "${GEMINI_WEB_GATEWAY_PID:-}" ] && kill "${GEMINI_WEB_GATEWAY_PID}" 2>/dev/null || true
  rm -f "$_pid_file"
  GEMINI_WEB_GATEWAY_PID=""
  GEMINI_WEB_GATEWAY_PID_FILE=""
  echo "Gemini Web API gateway failed to become healthy; see $_log_dir/gemini-web-api.log" >&2
  return 1
}

gemini_web_stop_gateway() {
  if [ "${GEMINI_WEB_GATEWAY_OWNED:-0}" != 1 ]; then
    return 0
  fi
  _pid=${GEMINI_WEB_GATEWAY_PID:-}
  _pid_file=${GEMINI_WEB_GATEWAY_PID_FILE:-}
  _port=$(gemini_web_port)
  if [ -z "$_pid" ]; then
    rm -f "$_pid_file"
    GEMINI_WEB_GATEWAY_OWNED=0
    GEMINI_WEB_GATEWAY_PID_FILE=""
    return 0
  fi
  # Status 2 means the listener changed. Do not fail the completed job.
  stop_owned_gateway_pid "$_pid" "$_port" "Gemini Web API gateway" 20 0.25 0 || {
    _rc=$?
    [ "$_rc" -eq 2 ] || return "$_rc"
  }
  rm -f "$_pid_file"
  GEMINI_WEB_GATEWAY_OWNED=0
  GEMINI_WEB_GATEWAY_PID=""
  GEMINI_WEB_GATEWAY_PID_FILE=""
}
