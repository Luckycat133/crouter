#!/bin/sh
# Pure origin planning is shared with the provider's catalog declaration.
# A malformed local endpoint cannot turn model discovery into a remote read.
songe_origin_plan() {
  _songe_url=${SONGE_URL:-http://127.0.0.1:7613}
  _songe_url=${_songe_url%/}
  case $_songe_url in http://127.0.0.1:*) _songe_port=${_songe_url#http://127.0.0.1:} ;; *) return 1 ;; esac
  case $_songe_port in ''|0*|*[!0-9]*|??????*) return 1 ;; esac
  [ "$_songe_port" -gt 0 ] && [ "$_songe_port" -le 65535 ]
}

songe_model_plan() {
  _songe_model=$1
  _songe_upstream_model=$1
  if [ "$1" = "$MODEL" ] && [ -n "${SONGE_UPSTREAM_MODEL:-}" ]; then
    _songe_upstream_model=$SONGE_UPSTREAM_MODEL
  fi
  songe_origin_plan || die 'SONGE_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port'
  _songe_uses_splash=0
  if [ -n "${SONGE_SPLASH_MODEL:-}" ] && [ "$SONGE_SPLASH_MODEL" = "$1" ]; then
    # Use exactly the same configured/validated port set as direct Splash.
    splash_port_plan
    splash_model_plan "$1"
    [ -n "${_splash_port:-}" ] && [ -n "${_splash_context_cap:-}" ] || die 'Invalid Splash binding plan'
    [ "$_songe_port" != "${_splash_port:-}" ] || die 'Songe and Splash listener ports must be distinct'
    _songe_splash_url=$BASE_URL
    _songe_uses_splash=1
  fi
  BASE_URL=http://127.0.0.1:7614
  HEALTH_CHECK_URL=
  MODEL_SERVICE=songe
}

songe_metadata_field() {
  printf '%s' "$_songe_snapshot" | "$NODE_BIN" -e '
    const fs=require("fs"),r=JSON.parse(fs.readFileSync(0,"utf8")),v=r[process.argv[1]];
    if(v!==null&&v!==undefined)process.stdout.write(String(v));
  ' "$1"
}
songe_metadata_snapshot() {
  set -- inspect "$_songe_url" "$_songe_model" "$_songe_upstream_model" "$1" "${_songe_installation:-}" "${_songe_service_version:-}" "${_songe_expected_alias:-}"
  if [ "$_songe_uses_splash" = 1 ]; then set -- "$@" "$_songe_python" "$_songe_config" "$_songe_splash_url"; fi
  _songe_snapshot=$("$NODE_BIN" "$LIB_DIR/songe-metadata.js" "$@") || return 1
}

songe_start() {
  _SONGE_PROXY_PID= _SONGE_SESSION_DIR= _SONGE_ADAPTER_READY=0 _SONGE_ADAPTER_RECORD=
  _SPLASH_LEASE= _SPLASH_SESSION_DIR= _SPLASH_SESSION_PID= _SPLASH_SYNC_DIR= _SPLASH_ACQUIRE_PID= _SPLASH_SYNC_READY=0
  _songe_installation= _songe_service_version= _songe_expected_alias=
  if [ "$_songe_uses_splash" = 1 ]; then
    _songe_python=${SONGE_PYTHON:-python3}
    _songe_config=${SONGE_CONFIG_FILE:-}
    if [ -z "$_songe_config" ]; then
      case $(uname -s) in
        Darwin) _songe_config="$HOME/Library/Application Support/songe/config.toml" ;;
        *) _songe_config="${XDG_DATA_HOME:-$HOME/.local/share}/songe/config.toml" ;;
      esac
    fi
  fi
  songe_metadata_snapshot "${CONTEXT_TOKENS:-}" || die 'Songe startup metadata or binding could not be verified'
  _songe_upstream_model=$(songe_metadata_field upstreamModel) || return 1
  _songe_installation=$(songe_metadata_field installationId) || return 1
  _songe_service_version=$(songe_metadata_field serviceVersion) || return 1
  _songe_expected_alias=$_songe_upstream_model
  _songe_context=$(songe_metadata_field context) || return 1
  if [ -n "$_songe_context" ]; then RUNTIME_CONTEXT_TOKENS=$_songe_context; fi
  if [ "$_songe_uses_splash" = 1 ]; then
    # The native helper requires a positive ceiling even for another Songe
    # model with no planned context. The known Splash preset is an upper
    # bound, never permission to widen a smaller catalog or client limit.
    _songe_planned_context=${CONTEXT_TOKENS:-}
    _songe_native_cap=${_splash_context_cap:-}
    for _songe_limit in "$_songe_planned_context" "$_songe_context"; do
      if [ -n "$_songe_limit" ] && [ "$_songe_limit" -lt "$_songe_native_cap" ]; then _songe_native_cap=$_songe_limit; fi
    done
    splash_start_sync "$_songe_native_cap"
    _songe_native_context=$RUNTIME_CONTEXT_TOKENS
    # A cold Splash load can take minutes. Recheck the same installation,
    # resolved public learner and serve-only version before exposing it.
    songe_metadata_snapshot "$_songe_native_context" || die 'Songe/Splash binding changed while the native model was loading'
    _songe_context=$(songe_metadata_field context) || return 1
    RUNTIME_CONTEXT_TOKENS=${_songe_context:-$_songe_native_context}
  fi
  _SONGE_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-songe-session.XXXXXX") || die 'Could not create Songe adapter session'
  chmod 700 "$_SONGE_SESSION_DIR"
  _songe_ready_file="$_SONGE_SESSION_DIR/ready.url"
  _songe_owner=${_local_self:-$$}
  "$NODE_BIN" "$LIB_DIR/songe-adapter.mjs" serve "$_SONGE_SESSION_DIR" "$_songe_owner" "$_songe_model" "$_songe_upstream_model" "$_songe_port" </dev/null >"$_SONGE_SESSION_DIR/adapter.log" 2>&1 &
  _SONGE_PROXY_PID=$!
  "$NODE_BIN" "$LIB_DIR/songe-adapter.mjs" register "$_SONGE_SESSION_DIR" "$_SONGE_PROXY_PID" "$_songe_owner" || die "Songe adapter exited before registration; inspect $_SONGE_SESSION_DIR/adapter.log"
  for _songe_try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    kill -0 "$_SONGE_PROXY_PID" 2>/dev/null || die "Songe adapter exited; inspect $_SONGE_SESSION_DIR/adapter.log"
    if [ -s "$_SONGE_SESSION_DIR/frontend.json" ]; then
      # Command substitution forks a transient subshell whose PID differs from
      # the owner the adapter recorded, so ready must run as a direct child
      # of this shell and pass its URL through a private file instead.
      (umask 077; : >"$_songe_ready_file")
      if "$NODE_BIN" "$LIB_DIR/songe-adapter.mjs" ready "$_SONGE_SESSION_DIR" "$_songe_model" "$_songe_upstream_model" "$_songe_port" >"$_songe_ready_file" 2>>"$_SONGE_SESSION_DIR/adapter.log"; then
        IFS= read -r _local_adapter_url <"$_songe_ready_file"
        rm -f "$_songe_ready_file"
        if [ -n "$_local_adapter_url" ]; then
          _SONGE_ADAPTER_RECORD=$_SONGE_SESSION_DIR/frontend.json
          _SONGE_ADAPTER_READY=1
          return 0
        fi
      else
        rm -f "$_songe_ready_file"
      fi
    fi
    sleep 0.1
  done
  die "Songe adapter did not become ready; inspect $_SONGE_SESSION_DIR/adapter.log"
}

songe_stop() {
  _songe_cleanup_rc=0
  if [ -n "${_SONGE_SESSION_DIR:-}" ]; then
    if [ -s "$_SONGE_SESSION_DIR/adapter.json" ]; then
      # The stop helper verifies the registered direct child before
      # publishing cancellation or signalling it; a PID alone is not proof.
      if "$NODE_BIN" "$LIB_DIR/songe-adapter.mjs" stop "$_SONGE_SESSION_DIR"; then
        if [ -n "${_SONGE_PROXY_PID:-}" ]; then wait "$_SONGE_PROXY_PID" 2>/dev/null || true; fi
        if [ "${_SONGE_ADAPTER_READY:-0}" = 1 ]; then rm -rf "$_SONGE_SESSION_DIR"; fi
        _SONGE_SESSION_DIR= _SONGE_PROXY_PID= _SONGE_ADAPTER_RECORD=
      else
        _songe_cleanup_rc=1
      fi
    else
      # TERM can arrive before the child imports its module or registration
      # finishes. It observes the marker/parent exit before binding a port.
      (umask 077; set -C; : >"$_SONGE_SESSION_DIR/cancelled") 2>/dev/null || [ -e "$_SONGE_SESSION_DIR/cancelled" ] || _songe_cleanup_rc=1
    fi
  fi
  # A failed adapter cleanup must not discard or skip this session's exact
  # Splash lease. Its registry independently protects every other lease.
  if [ "${_songe_uses_splash:-0}" = 1 ]; then splash_stop || _songe_cleanup_rc=1; fi
  return "$_songe_cleanup_rc"
}
