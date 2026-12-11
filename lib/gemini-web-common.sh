#!/bin/sh
# Shared helpers for the local Gemini Web HTTP gateway provider.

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
  curl -fsS --max-time 2 "$(gemini_web_base_url)/health" 2>/dev/null | grep -Fq '"service":"gemini-web-api"'
}

gemini_web_listener_pid() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -t -a -iTCP:"$(gemini_web_port)" -sTCP:LISTEN 2>/dev/null | head -n 1
  fi
}

gemini_web_clear_ownership() {
  # Only this session's unique handoff file can be removed. Never consult the
  # legacy per-port pid file, which may belong to another launcher.
  if [ -n "${GEMINI_WEB_GATEWAY_PID_FILE:-}" ] && [ -n "${GEMINI_WEB_GATEWAY_PID:-}" ] &&
     [ -f "$GEMINI_WEB_GATEWAY_PID_FILE" ]; then
    _gw_recorded_pid=
    IFS= read -r _gw_recorded_pid < "$GEMINI_WEB_GATEWAY_PID_FILE" || true
    [ "$_gw_recorded_pid" != "$GEMINI_WEB_GATEWAY_PID" ] || rm -f "$GEMINI_WEB_GATEWAY_PID_FILE"
  fi
  GEMINI_WEB_GATEWAY_OWNED=0
  GEMINI_WEB_GATEWAY_PID=""
  GEMINI_WEB_GATEWAY_PID_FILE=""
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

  _gw_existing_pid=$(gemini_web_listener_pid)
  if [ -n "$_gw_existing_pid" ]; then
    # A slow health response does not transfer a shared/LaunchAgent listener's
    # ownership to this session, and must not trigger a competing server.
    if [ "${GEMINI_WEB_GATEWAY_OWNED:-0}" != 1 ] ||
       [ "${GEMINI_WEB_GATEWAY_PID:-}" != "$_gw_existing_pid" ]; then
      gemini_web_clear_ownership
    fi
    _gw_wait=0
    while [ "$_gw_wait" -lt 40 ]; do
      gemini_web_gateway_running && return 0
      sleep 0.25
      _gw_wait=$((_gw_wait + 1))
    done
    echo "Existing Gemini Web API gateway on 127.0.0.1:$(gemini_web_port) did not become healthy." >&2
    return 1
  fi

  gemini_web_clear_ownership

  _cli=$(gemini_web_cli_bin)
  [ -n "$_cli" ] && [ -x "$_cli" ] || {
    echo "gemini-web-cli not found; install gemini-web-mcp first or set GEMINI_WEB_CLI_BIN" >&2
    return 1
  }

  _log_dir=${LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/logs}
  mkdir -p "$_log_dir"
  _port=$(gemini_web_port)
  _pid_file=$(mktemp "$_log_dir/gemini-web-api-$_port.XXXXXX") || return 1
  echo "Starting Gemini Web API gateway on 127.0.0.1:$_port ..."
  # Launch in a detached subshell so the parent shell's job table never owns it
  # and does not emit "Terminated: 15" when POST_STOP stops it.
  (
    nohup env \
      GEMINI_BROWSER_AUTO_LOAD="${GEMINI_BROWSER_AUTO_LOAD:-true}" \
      GEMINI_AUTO_REFRESH="false" \
      GEMINI_COOKIE_PATH="${GEMINI_COOKIE_PATH:-$HOME/.local/state/gemini-web-mcp/cookies}" \
      GEMINI_OPERATION_DB_PATH="${GEMINI_OPERATION_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/operations.sqlite3}" \
      GEMINI_CLEANUP_DB_PATH="${GEMINI_CLEANUP_DB_PATH:-$HOME/.local/state/gemini-web-mcp/dsh/cleanup.sqlite3}" \
      GEMINI_CHAT_RETENTION_SECONDS="${GEMINI_CHAT_RETENTION_SECONDS:-0}" \
      "$_cli" serve --host 127.0.0.1 --port "$_port" --log-level warning \
      </dev/null >> "$_log_dir/gemini-web-api.log" 2>&1 &
    printf '%s\n' "$!" > "$_pid_file"
  )
  [ -s "$_pid_file" ] && IFS= read -r GEMINI_WEB_GATEWAY_PID < "$_pid_file" || true
  if [ -z "${GEMINI_WEB_GATEWAY_PID:-}" ]; then
    rm -f "$_pid_file"
    echo "Gemini Web API gateway did not record its startup PID." >&2
    return 1
  fi
  GEMINI_WEB_GATEWAY_PID_FILE=$_pid_file

  _i=0
  while [ "$_i" -lt 40 ]; do
    if gemini_web_gateway_running; then
      _listener_pid=$(gemini_web_listener_pid)
      if [ -n "$_listener_pid" ] && [ "$_listener_pid" != "$GEMINI_WEB_GATEWAY_PID" ]; then
        # A different starter won the bind race. Reuse its healthy service,
        # but retain no ownership of that listener or its handoff file.
        gemini_web_clear_ownership
        return 0
      fi
      if kill -0 "$GEMINI_WEB_GATEWAY_PID" 2>/dev/null; then
        GEMINI_WEB_GATEWAY_OWNED=1
      else
        gemini_web_clear_ownership
      fi
      echo "Gemini Web API gateway is up."
      return 0
    fi
    sleep 0.25
    _i=$((_i + 1))
  done
  if kill -0 "$GEMINI_WEB_GATEWAY_PID" 2>/dev/null; then
    kill -TERM "$GEMINI_WEB_GATEWAY_PID" 2>/dev/null || true
  fi
  gemini_web_clear_ownership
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
  _gw_recorded_pid=
  if [ -n "$_pid_file" ] && [ -f "$_pid_file" ]; then
    IFS= read -r _gw_recorded_pid < "$_pid_file" || true
  fi
  if [ -z "$_pid" ] || [ "$_gw_recorded_pid" != "$_pid" ]; then
    gemini_web_clear_ownership
    return 0
  fi
  if command -v lsof >/dev/null 2>&1; then
    _listener_pid=$(lsof -t -a -iTCP:"$_port" -sTCP:LISTEN 2>/dev/null | head -n 1)
    if [ -n "$_listener_pid" ] && [ "$_listener_pid" != "$_pid" ]; then
      gemini_web_clear_ownership
      return 0
    fi
  fi
  kill -TERM "$_pid" 2>/dev/null || true
  _i=0
  while [ "$_i" -lt 20 ]; do
    kill -0 "$_pid" 2>/dev/null || break
    sleep 0.25
    _i=$((_i + 1))
  done
  kill -0 "$_pid" 2>/dev/null && kill -KILL "$_pid" 2>/dev/null || true
  gemini_web_clear_ownership
}
