#!/bin/sh
# Claude Code launch with isolated env. Sourced by bin/crouter.
# launch_claude <main_model> <bypass_auth> [claude args...]
#   Builds a minimal, terminal-safe env -i environment using a private data
#   pipe rather than credential-bearing command arguments, then execs Claude.
# Reads these globals at call time: CLAUDE_BIN, EFFORT, EXTRA_ENV, MODEL_*,
# CONTEXT_TOKENS, MAX_OUTPUT_TOKENS, CLIENT_OUTPUT_TOKENS, AUTO_COMPACT_TOKENS, AUTH_MODE, AUTH_TOKEN, KEYPOOL_URL,
# BASE_URL, POST_STOP,
# and the standard shell vars (LANG, TERM, SHELL, PATH, USER, HOME, COLORTERM).

# Claude Code's Vertex region overrides are version-specific. Admit only the
# documented Claude family/version forms, not arbitrary VERTEX_REGION_* names.
_vertex_region_name_ok() {
  case $1 in
    VERTEX_REGION_CLAUDE_*) _vr_suffix=${1#VERTEX_REGION_CLAUDE_} ;;
    *) return 1 ;;
  esac
  case $_vr_suffix in
    OPUS_*|SONNET_*|HAIKU_*|FABLE_*)
      _vr_version=${_vr_suffix#*_}
      case $_vr_version in
        OPUS_*|SONNET_*|HAIKU_*|FABLE_*) return 1 ;;
      esac
      ;;
    [0-9]*_OPUS|[0-9]*_SONNET|[0-9]*_HAIKU|[0-9]*_FABLE)
      _vr_prefix=${_vr_suffix%_*}
      case $_vr_prefix in
        *_OPUS|*_SONNET|*_HAIKU|*_FABLE) return 1 ;;
      esac
      _vr_version=$_vr_prefix
      ;;
    *) return 1 ;;
  esac
  case $_vr_version in
    ''|_*|*_|*__*|*[!0-9_]*) return 1 ;;
    [0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

# All configured env sources share one policy. Core launch decisions and
# loader/terminal variables are reserved, including when a provider declares
# them in PASSTHROUGH_ENV. Native deployment tier pins are the explicit exception.
_launch_env_name_ok() {
  case $1 in
    ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*|_CROUTER_WIRE_*|LD_*|DYLD_*|PATH|IFS|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CURL_CA_BUNDLE|GIT_SSH_COMMAND|SHELLOPTS|BASHOPTS|PS4|BASH_XTRACEFD|HOSTALIASES|TMPDIR|SHELL|HOME|USER|LOGNAME|LANG|COLORTERM|TERM|PWD|OLDPWD|SHLVL|CDPATH|_|CLAUDE_CODE_OAUTH_TOKEN) return 1 ;;
  esac
  return 0
}
_launch_env_reserved() {
  case $1 in
    ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_MAX_CONTEXT_TOKENS|CLAUDE_CODE_MAX_OUTPUT_TOKENS|CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY) return 0 ;;
    ANTHROPIC_DEFAULT_OPUS_MODEL|ANTHROPIC_DEFAULT_SONNET_MODEL|ANTHROPIC_DEFAULT_HAIKU_MODEL|CLAUDE_CODE_SUBAGENT_MODEL)
      case ${NATIVE_BACKEND:-} in bedrock|vertex|foundry) return 1 ;; *) return 0 ;; esac ;;
  esac
  return 1
}
_crouter_stream_launch_env() {
  _sle_nl='
'
  for _sle_pair in "$@"; do
    [ "$_sle_pair" != -- ] || { printf 'X\n'; return; }
    _sle_key=${_sle_pair%%=*}; _sle_value=${_sle_pair#*=}
    printf 'N%s\n' "$_sle_key" || return 1
    while :; do
      case $_sle_value in
        *"$_sle_nl"*)
          printf 'L%s\n' "${_sle_value%%"$_sle_nl"*}" || return 1
          _sle_value=${_sle_value#*"$_sle_nl"} ;;
        *) printf 'E%s\n' "$_sle_value" || return 1; break ;;
      esac
    done
  done
  return 1
}
_crouter_exec_launch_env() {
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
  [ "$#" -gt 1 ] || return 125
  shift
  # Only the real Claude argv reaches the external env executable. The
  # assignments stay in shell memory and the private inherited pipe.
  exec "$_launch_env_command" -i /bin/sh "$_launch_env_helper" "$@"
}

launch_claude() {
  _main_model=$1; _bypass=$2; shift 2

  [ -n "$CLAUDE_BIN" ] || die "claude binary not found; set CLAUDE_BIN in config.sh"
  [ -x "$CLAUDE_BIN" ] || die "claude binary is not executable: $CLAUDE_BIN"

  _launch_env_helper="${LIB_DIR:-${ROOT_DIR:-}/lib}/launch-env.sh"
  [ -r "$_launch_env_helper" ] || die 'isolated launch environment helper is missing'
  _launch_env_command=$(command -p -v env 2>/dev/null) || die 'env utility is unavailable'
  [ -x "$_launch_env_command" ] || die 'env utility is not executable'

  # Inspect actual caller options once, before injecting managed flags. A
  # trailing literal prompt/argument after -- is never an override.
  _has_mcp_override=0 _has_strict_mcp=0 _has_bypass=0 _has_effort=0
  for _arg in "$@"; do
    case $_arg in
      --) break ;;
      --mcp-config|--mcp-config=*) _has_mcp_override=1 ;;
      --strict-mcp-config) _has_strict_mcp=1 ;;
      --dangerously-skip-permissions|--permission-mode|--permission-mode=*) _has_bypass=1 ;;
      --effort|--effort=*) _has_effort=1 ;;
    esac
  done
  set -- "$CLAUDE_BIN" "$@"
  if [ -n "${PROVIDER_MCP_CONFIG:-}" ]; then
    if [ "$_has_mcp_override" -eq 0 ]; then
      _claude_bin=$1; shift
      if [ "${CROUTER_STRICT_PROVIDER_MCP:-1}" = 1 ] && [ "$_has_strict_mcp" -eq 0 ]; then
        set -- "$_claude_bin" --strict-mcp-config --mcp-config "$PROVIDER_MCP_CONFIG" "$@"
      else
        set -- "$_claude_bin" --mcp-config "$PROVIDER_MCP_CONFIG" "$@"
      fi
    else
      info 'warn: explicit Claude MCP config overrides crouter profile'
    fi
  fi

  if [ -n "${PROVIDER_PLUGIN_DIRS:-}" ]; then
    _old_ifs=$IFS _launch_restore_glob=0
    case $- in *f*) ;; *) _launch_restore_glob=1; set -f ;; esac
    IFS='
'
    for _plugin_dir in $PROVIDER_PLUGIN_DIRS; do
      _claude_bin=$1; shift
      set -- "$_claude_bin" --plugin-dir "$_plugin_dir" "$@"
    done
    IFS=$_old_ifs
    [ "$_launch_restore_glob" -eq 0 ] || set +f
  fi
  if [ "${BYPASS_PERMISSIONS:-0}" = 1 ] && [ "$_has_bypass" -eq 0 ]; then
    _claude_bin=$1; shift; set -- "$_claude_bin" --dangerously-skip-permissions "$@"
  fi

  _launch_effort=${EFFORT:-}
  case "$_launch_effort" in
    ""|low|medium|high|xhigh|max) ;;
    *) info "warn: EFFORT is not a valid Claude Code effort level (low|medium|high|xhigh|max); ignoring"; _launch_effort= ;;
  esac
  if [ -n "$_launch_effort" ] && [ "$_has_effort" -eq 0 ]; then
    _claude_bin=$1; shift; set -- "$_claude_bin" --effort "$_launch_effort" "$@"
  fi

  # The delimiter separates private env pairs from the unmodified child argv.
  # Managed asset credentials take priority over generic provider env values.
  set -- -- "$@"
  _seen_env_keys= _blank_api_key=0 _local_auth_set=0 _local_auth_token=
  _old_ifs=$IFS _launch_restore_glob=0
  case $- in *f*) ;; *) _launch_restore_glob=1; set -f ;; esac
  IFS='
'
  for _env_source in asset provider; do
    case $_env_source in asset) _env_block=${PROVIDER_ASSET_ENV:-} ;; provider) _env_block=${EXTRA_ENV:-} ;; esac
    for _pair in $_env_block; do
      case $_pair in *=*) ;; *) info 'warn: ignoring malformed provider env entry'; continue ;; esac
      _env_key=${_pair%%=*} _env_value=${_pair#*=}
      if ! _launch_env_name_ok "$_env_key"; then info 'warn: skipping disallowed provider env key'; continue; fi
      _cr=$(printf '\r')
      case $_pair in *"$_cr"*) info "warn: skipping control-char env entry: $_env_key"; continue ;; esac
      case $_env_key in
        ANTHROPIC_API_KEY)
          # OpenRouter/local providers explicitly blank the unused API header.
          # This cannot erase a real or managed keypool credential.
          if [ "$_env_source" = provider ] && [ -z "$_env_value" ]; then _blank_api_key=1; fi
          continue ;;
        ANTHROPIC_AUTH_TOKEN)
          # The no-auth local adapter/gateway sentinel is a declared provider
          # value, not permission for other providers to replace auth.
          if [ "$_env_source" = provider ] && [ "${AUTH_MODE:-}" = none ] && [ -z "${NATIVE_BACKEND:-}${KEYPOOL_URL:-}${AUTH_TOKEN:-}" ] && [ "$_local_auth_set" -eq 0 ]; then
            _local_auth_set=1 _local_auth_token=$_env_value
          fi
          continue ;;
      esac
      if _launch_env_reserved "$_env_key"; then continue; fi
      case " $_seen_env_keys " in *" $_env_key "*) continue ;; esac
      _seen_env_keys="$_seen_env_keys $_env_key"
      set -- "$_pair" "$@"
    done
  done
  IFS=$_old_ifs
  _native_pass_names=${PASSTHROUGH_ENV:-}
  if [ "${NATIVE_BACKEND:-}" = vertex ]; then
    _vertex_region_names=$(command -p env 2>/dev/null | LC_ALL=C sed -n '/^VERTEX_REGION_CLAUDE_[A-Z0-9_]*=/s/=.*//p' || true)
    for _vertex_name in $_vertex_region_names; do
      if _vertex_region_name_ok "$_vertex_name"; then _native_pass_names="${_native_pass_names:+$_native_pass_names }$_vertex_name"; fi
    done
    for _vertex_name in $(set 2>/dev/null | LC_ALL=C sed -n '/^VERTEX_REGION_CLAUDE_[A-Z0-9_]*=/s/=.*//p' || true); do
      if _vertex_region_name_ok "$_vertex_name"; then
        case " $_native_pass_names " in *" $_vertex_name "*) ;; *) _native_pass_names="${_native_pass_names:+$_native_pass_names }$_vertex_name" ;; esac
      fi
    done
  fi
  _launch_nl='
'
  for _pass_name in $_native_pass_names; do
    _launch_env_name_ok "$_pass_name" || continue
    if _launch_env_reserved "$_pass_name"; then continue; fi
    case " $_seen_env_keys " in *" $_pass_name "*) continue ;; esac
    export "${_pass_name?}" 2>/dev/null || continue
    _pass_value=$(command -p printenv "$_pass_name" 2>/dev/null; _pass_rc=$?; printf x; exit "$_pass_rc") || continue
    _pass_value=${_pass_value%x}
    _pass_value=${_pass_value%"$_launch_nl"}
    if [ -n "$_pass_value" ]; then
      _seen_env_keys="$_seen_env_keys $_pass_name"
      set -- "$_pass_name=$_pass_value" "$@"
    fi
  done
  [ "$_launch_restore_glob" -eq 0 ] || set +f

  case ${NATIVE_BACKEND:-} in
    bedrock) set -- 'CLAUDE_CODE_USE_BEDROCK=1' "$@" ;;
    vertex) set -- 'CLAUDE_CODE_USE_VERTEX=1' "$@" ;;
    foundry) set -- 'CLAUDE_CODE_USE_FOUNDRY=1' "$@" ;;
    *)
      set -- "CLAUDE_CODE_SUBAGENT_MODEL=$MODEL_SUBAGENT" "$@"
      set -- "ANTHROPIC_DEFAULT_HAIKU_MODEL=$MODEL_HAIKU" "$@"
      set -- "ANTHROPIC_DEFAULT_SONNET_MODEL=$MODEL_SONNET" "$@"
      set -- "ANTHROPIC_DEFAULT_OPUS_MODEL=$MODEL_OPUS" "$@"
      ;;
  esac
  set -- "ANTHROPIC_MODEL=$_main_model" "$@"
  _client_context_tokens=${RUNTIME_CONTEXT_TOKENS:-${CONTEXT_TOKENS:-}}
  if [ -n "${RUNTIME_CONTEXT_TOKENS:-}" ]; then
    case $RUNTIME_CONTEXT_TOKENS in ''|*[!0-9]*|??????????*) die 'invalid runtime context limit' ;; esac
    [ "$RUNTIME_CONTEXT_TOKENS" -gt 0 ] || die 'invalid runtime context limit'
    if [ -n "${CONTEXT_TOKENS:-}" ] && [ "$RUNTIME_CONTEXT_TOKENS" -gt "$CONTEXT_TOKENS" ]; then die 'runtime context exceeds planned context'; fi
  fi
  [ -z "$_client_context_tokens" ] || set -- "CLAUDE_CODE_MAX_CONTEXT_TOKENS=$_client_context_tokens" "$@"
  _client_output_tokens=${MAX_OUTPUT_TOKENS:-${CLIENT_OUTPUT_TOKENS:-}}
  if [ -n "$_client_output_tokens" ] && [ -n "$_client_context_tokens" ] && [ "$_client_output_tokens" -gt "$_client_context_tokens" ]; then
    _client_output_tokens=$_client_context_tokens
  fi
  [ -z "$_client_output_tokens" ] || set -- "CLAUDE_CODE_MAX_OUTPUT_TOKENS=$_client_output_tokens" "$@"
  _client_compact_tokens=${AUTO_COMPACT_TOKENS:-}
  if [ -n "${RUNTIME_CONTEXT_TOKENS:-}" ]; then
    if [ -z "$_client_compact_tokens" ]; then _client_compact_tokens=$RUNTIME_CONTEXT_TOKENS
    elif [ "$_client_compact_tokens" -gt "$RUNTIME_CONTEXT_TOKENS" ]; then die 'auto-compaction window exceeds runtime context'; fi
  fi
  [ -z "$_client_compact_tokens" ] || set -- "CLAUDE_CODE_AUTO_COMPACT_WINDOW=$_client_compact_tokens" "$@"

  _launch_has_api=0 _launch_base=$BASE_URL
  if [ -n "${NATIVE_BACKEND:-}" ]; then
    :
  elif [ -n "${KEYPOOL_URL:-}" ] && [ "$_bypass" -eq 0 ]; then
    _launch_base=$KEYPOOL_URL _launch_has_api=1
    set -- "ANTHROPIC_API_KEY=${KEYPOOL_AUTH_TOKEN:-keypool-local}" "$@"
    set -- "ANTHROPIC_AUTH_TOKEN=${KEYPOOL_AUTH_TOKEN:-keypool-local}" "$@"
  elif [ "${AUTH_MODE:-}" = keypool ] && [ "$_bypass" -eq 0 ]; then
    die 'keypool proxy not started'
  elif [ -n "${AUTH_TOKEN:-}" ]; then
    case ${_AUTH_SCHEME:-both} in
      bearer) set -- "ANTHROPIC_AUTH_TOKEN=$AUTH_TOKEN" "$@" ;;
      x-api-key) _launch_has_api=1; set -- "ANTHROPIC_API_KEY=$AUTH_TOKEN" "$@" ;;
      *) _launch_has_api=1; set -- "ANTHROPIC_API_KEY=$AUTH_TOKEN" "ANTHROPIC_AUTH_TOKEN=$AUTH_TOKEN" "$@" ;;
    esac
  elif [ "$_local_auth_set" -eq 1 ]; then
    set -- "ANTHROPIC_AUTH_TOKEN=$_local_auth_token" "$@"
  fi
  if [ -z "${NATIVE_BACKEND:-}" ]; then
    if [ "$_blank_api_key" -eq 1 ] && [ "$_launch_has_api" -eq 0 ]; then set -- 'ANTHROPIC_API_KEY=' "$@"; fi
    set -- "ANTHROPIC_BASE_URL=$_launch_base" "$@"
  fi

  set -- "LANG=${LANG:-en_US.UTF-8}" "$@"
  set -- "COLORTERM=${COLORTERM:-truecolor}" "$@"
  set -- "TERM=${TERM:-xterm-256color}" "$@"
  set -- "SHELL=${SHELL:-/bin/zsh}" "$@"
  set -- "PATH=$PATH" "$@"
  set -- "USER=${USER:-${LOGNAME:-$(id -un)}}" "$@"
  set -- "HOME=$HOME" "$@"

  _crouter_cleanup_done=0
  _crouter_pending_signal=0
  _cg_pid=""
  _crouter_launch_cleanup() {
    [ "${_crouter_cleanup_done:-0}" -eq 0 ] || return 0
    _crouter_cleanup_done=1
    # Repeated terminal signals must not interrupt the one owned cleanup.
    trap '' INT TERM HUP
    if [ -n "${POST_STOP:-}" ]; then
      if command -v crouter_safe_eval >/dev/null 2>&1; then
        crouter_safe_eval "$POST_STOP" "POST_STOP" || true
      elif [ "$POST_STOP" = '_crouter_internal_post_stop' ]; then
        if command -v crouter_internal_post_stop_cleanup >/dev/null 2>&1; then
          crouter_internal_post_stop_cleanup || true
        else
          if [ -n "${CROUTER_GATEWAY_PID:-}" ]; then
            case ${CROUTER_GATEWAY_PID} in
              *[!0-9]*|''|0|1) ;;
              *) kill "${CROUTER_GATEWAY_PID}" 2>/dev/null || true; wait "${CROUTER_GATEWAY_PID}" 2>/dev/null || true ;;
            esac
          fi
          if [ -n "${CROUTER_GATEWAY_ROUTES_FILE:-}" ]; then
            rm -f "${CROUTER_GATEWAY_ROUTES_FILE}" 2>/dev/null || true
          fi
        fi
      elif [ "${CROUTER_ALLOW_UNSAFE_HOOKS:-0}" = 1 ]; then
        if command -v crouter_safe_eval >/dev/null 2>&1; then
          crouter_safe_eval "$POST_STOP" "POST_STOP" || true
        else
          eval "$POST_STOP" || true
        fi
      fi
    fi
    { exec 3<&-; } 2>/dev/null || true
    if command -v stop_reap_pid >/dev/null 2>&1; then
      stop_reap_pid "${KEYPOOL_PID:-}"
    elif [ -n "${KEYPOOL_PID:-}" ]; then
      case ${KEYPOOL_PID} in
        *[!0-9]*|''|0|1) ;;
        *) kill "${KEYPOOL_PID}" 2>/dev/null || true; wait "${KEYPOOL_PID}" 2>/dev/null || true ;;
      esac
    fi
    if command -v cleanup_provider_assets >/dev/null 2>&1; then
      cleanup_provider_assets || true
    fi
    if command -v stop_reap_pid >/dev/null 2>&1; then
      stop_reap_pid "${_cg_pid:-}"
    elif [ -n "${_cg_pid:-}" ]; then
      case ${_cg_pid} in
        *[!0-9]*|''|0|1) ;;
        *) kill "${_cg_pid}" 2>/dev/null || true; wait "${_cg_pid}" 2>/dev/null || true ;;
      esac
    fi
    return 0
  }

  _crouter_launch_signal() {
    [ "$_crouter_pending_signal" -ne 0 ] || _crouter_pending_signal=$1
    [ -n "${_cg_pid:-}" ] || return 0
    trap '' INT TERM HUP
    _crouter_launch_cleanup
    exit "$_crouter_pending_signal"
  }

  trap '_crouter_launch_cleanup' EXIT
  trap '_crouter_launch_signal 130' INT
  trap '_crouter_launch_signal 143' TERM
  trap '_crouter_launch_signal 129' HUP

  [ "$_crouter_pending_signal" -eq 0 ] || exit "$_crouter_pending_signal"
  if { true >&3; } 2>/dev/null; then
    info 'warn: fd 3 already open before launch_claude stdin capture'
  fi
  exec 3<&0
  _crouter_stream_launch_env "$@" 3<&- | _crouter_exec_launch_env "$@" &
  _cg_pid=$!
  exec 3<&-
  if [ "$_crouter_pending_signal" -ne 0 ]; then
    _pending_signal=$_crouter_pending_signal
    _crouter_launch_cleanup
    exit "$_pending_signal"
  fi
  wait "$_cg_pid"
  _rc=$?
  _cg_pid=""
  _crouter_launch_cleanup
  trap - EXIT INT TERM HUP
  [ "$_crouter_pending_signal" -eq 0 ] || exit "$_crouter_pending_signal"
  if [ "$_rc" -eq 0 ] && [ "$_bypass" -eq 0 ] && [ "${LAUNCH_SAVE_ON_SUCCESS:-0}" -eq 1 ]; then
    if [ -n "${NODE_BIN:-}" ] && [ -f "$LIB_DIR/model-state.js" ]; then
      "$NODE_BIN" "$LIB_DIR/model-state.js" write-if-current "$PROVIDER_NAME" "$_main_model" "$LAUNCH_SAVED_CONTEXT" "$LAUNCH_SAVED_OUTPUT" "$LAUNCH_SELECTION_REVISION" ||
        info 'warn: Claude Code exited successfully; model selection could not be saved'
    else
      remember_last_selected_model "$PROVIDER_NAME" "$_main_model" || info 'warn: model selection could not be saved'
    fi
  fi
  if [ "$_rc" -eq 0 ] && [ "$_bypass" -eq 0 ] && [ "${LAUNCH_RECORD_RECENT:-0}" -eq 1 ] &&
     [ -n "${NODE_BIN:-}" ] && [ -f "$LIB_DIR/model-state.js" ]; then
    "$NODE_BIN" "$LIB_DIR/model-state.js" recent "$PROVIDER_NAME" "$_main_model" ||
      info 'warn: Claude Code exited successfully; recent launches could not be updated'
  fi
  exit "${_rc:-0}"
}
