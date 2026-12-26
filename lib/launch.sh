#!/bin/sh
# Claude Code launch with isolated env. Sourced by bin/crouter.
# launch_claude <main_model> <bypass_auth> [claude args...]
#   Builds a minimal, terminal-safe "env -i" environment and launches Claude Code
#   as a child process (so POST_STOP / any local proxy is reaped on exit).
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

launch_claude() {
  _main_model=$1; _bypass=$2; shift 2

  [ -n "$CLAUDE_BIN" ] || die "claude binary not found; set CLAUDE_BIN in config.sh"
  [ -x "$CLAUDE_BIN" ] || die "claude binary is not executable: $CLAUDE_BIN"

  # Build "env -i KEY=VAL ... claude args..." via positional parameters so
  # values with spaces survive. Everything is prepended in front of "$@".
  set -- "$CLAUDE_BIN" "$@"

  if [ -n "${PROVIDER_MCP_CONFIG:-}" ]; then
    _has_mcp_override=0
    for _arg in "$@"; do
      case $_arg in --mcp-config|--mcp-config=*|--strict-mcp-config) _has_mcp_override=1; break ;; esac
    done
    if [ "$_has_mcp_override" -eq 0 ]; then
      _claude_bin=$1; shift
      if [ "${CROUTER_STRICT_PROVIDER_MCP:-1}" = 1 ]; then
        set -- "$_claude_bin" "--strict-mcp-config" "--mcp-config" "$PROVIDER_MCP_CONFIG" "$@"
      else
        set -- "$_claude_bin" "--mcp-config" "$PROVIDER_MCP_CONFIG" "$@"
      fi
    else
      info "warn: explicit Claude MCP flags override crouter profile '$PROVIDER_MCP_CONFIG'"
    fi
  fi

  if [ -n "${PROVIDER_PLUGIN_DIRS:-}" ]; then
    _old_ifs=$IFS
    IFS='
'
    for _plugin_dir in $PROVIDER_PLUGIN_DIRS; do
      _claude_bin=$1; shift
      set -- "$_claude_bin" "--plugin-dir" "$_plugin_dir" "$@"
    done
    IFS=$_old_ifs
  fi

  if [ "${BYPASS_PERMISSIONS:-0}" = "1" ]; then
    _has_bypass=0
    for _arg in "$@"; do
      case "$_arg" in
        --dangerously-skip-permissions|--permission-mode|--permission-mode=*) _has_bypass=1; break ;;
      esac
    done
    if [ "$_has_bypass" -eq 0 ]; then
      _claude_bin="$1"; shift
      set -- "$_claude_bin" "--dangerously-skip-permissions" "$@"
    fi
  fi

  _launch_effort=${EFFORT:-}
  case "$_launch_effort" in
    ""|low|medium|high|xhigh|max) ;;
    *) info "warn: EFFORT is not a valid Claude Code effort level (low|medium|high|xhigh|max); ignoring"; _launch_effort= ;;
  esac
  if [ -n "$_launch_effort" ]; then
    _has_effort=0
    for _arg in "$@"; do
      case "$_arg" in --effort|--effort=*) _has_effort=1; break ;; esac
    done
    if [ "$_has_effort" -eq 0 ]; then
      _claude_bin="$1"; shift
      set -- "$_claude_bin" "--effort" "$_launch_effort" "$@"
    fi
  fi

  _seen_env_keys=''
  for _env_block in "${EXTRA_ENV:-}" "${PROVIDER_ASSET_ENV:-}"; do
    [ -n "$_env_block" ] || continue
    _old_ifs=$IFS
    IFS='
'
    for _pair in $_env_block; do
      [ -n "$_pair" ] || continue
      case $_pair in
        [A-Za-z_]*=*)
          _env_key=${_pair%%=*}
          case $_env_key in
            *[!A-Za-z0-9_]*|LD_*|DYLD_*|PATH|IFS|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CURL_CA_BUNDLE|GIT_SSH_COMMAND|SHELLOPTS|PS4|HOSTALIASES|TMPDIR|SHELL)
              info "warn: skipping disallowed env key in launch_claude: $_env_key"
              continue ;;
          esac
          _cr=$(printf '\r')
          case $_pair in
            *"$_cr"*)
              info "warn: skipping control-char env entry in launch_claude: $_env_key"
              continue ;;
          esac
          case " $_seen_env_keys " in
            *" $_env_key "*) continue ;;
          esac
          _seen_env_keys="$_seen_env_keys $_env_key"
          set -- "$_pair" "$@"
          ;;
        *)
          info "warn: ignoring malformed env entry in launch_claude: $_pair"
          ;;
      esac
    done
    IFS=$_old_ifs
  done

  _native_pass_names=${PASSTHROUGH_ENV:-}
  if [ "${NATIVE_BACKEND:-}" = vertex ]; then
    _vertex_region_names=$(env 2>/dev/null | LC_ALL=C sed -n '/^VERTEX_REGION_CLAUDE_[A-Z0-9_]*=/s/=.*//p' || true)
    for _vertex_name in $_vertex_region_names; do
      if _vertex_region_name_ok "$_vertex_name"; then
        _native_pass_names="${_native_pass_names:+$_native_pass_names }$_vertex_name"
      fi
    done
    # Include unexported VERTEX_REGION_CLAUDE_* variables set by config.sh in the current shell.
    for _vertex_name in $(set 2>/dev/null | LC_ALL=C sed -n '/^VERTEX_REGION_CLAUDE_[A-Z0-9_]*=/s/=.*//p' || true); do
      if _vertex_region_name_ok "$_vertex_name"; then
        case " $_native_pass_names " in
          *" $_vertex_name "*) ;;
          *) _native_pass_names="${_native_pass_names:+$_native_pass_names }$_vertex_name" ;;
        esac
      fi
    done
  fi
  for _pass_name in $_native_pass_names; do
    case $_pass_name in
      ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;;
    esac
    export "${_pass_name?}" 2>/dev/null || continue
    _pass_value=$(printenv "$_pass_name" 2>/dev/null || true)
    [ -n "$_pass_value" ] && set -- "$_pass_name=$_pass_value" "$@"
  done

  case ${NATIVE_BACKEND:-} in
    bedrock|vertex|foundry) ;;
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

  if [ -n "${NATIVE_BACKEND:-}" ]; then
    :
  elif [ -n "${KEYPOOL_URL:-}" ] && [ "$_bypass" -eq 0 ]; then
    set -- "ANTHROPIC_BASE_URL=$KEYPOOL_URL" "$@"
    set -- "ANTHROPIC_API_KEY=${KEYPOOL_AUTH_TOKEN:-keypool-local}" "$@"
    set -- "ANTHROPIC_AUTH_TOKEN=${KEYPOOL_AUTH_TOKEN:-keypool-local}" "$@"
  elif [ "${AUTH_MODE:-}" = "keypool" ] && [ "$_bypass" -eq 0 ]; then
    die "keypool proxy not started"
  elif [ -n "${AUTH_TOKEN:-}" ]; then
    case "${_AUTH_SCHEME:-both}" in
      bearer)
        set -- "ANTHROPIC_AUTH_TOKEN=$AUTH_TOKEN" "$@" ;;
      x-api-key)
        set -- "ANTHROPIC_API_KEY=$AUTH_TOKEN" "$@" ;;
      *)
        set -- "ANTHROPIC_API_KEY=$AUTH_TOKEN" "$@"
        set -- "ANTHROPIC_AUTH_TOKEN=$AUTH_TOKEN" "$@" ;;
    esac
  elif [ "${AUTH_MODE:-}" = "none" ] && [ -n "${EXTRA_ENV:-}" ]; then
    _old_ifs=$IFS
    IFS='
'
    for _pair in $EXTRA_ENV; do
      case $_pair in
        ANTHROPIC_AUTH_TOKEN=*)
          _gw_tok=${_pair#ANTHROPIC_AUTH_TOKEN=}
          [ -n "$_gw_tok" ] && set -- "ANTHROPIC_AUTH_TOKEN=$_gw_tok" "$@"
          ;;
      esac
    done
    IFS=$_old_ifs
  fi
  if [ -z "${NATIVE_BACKEND:-}" ]; then
    set -- "ANTHROPIC_BASE_URL=${KEYPOOL_URL:-$BASE_URL}" "$@"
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
    if [ -n "${POST_STOP:-}" ]; then
      if command -v crouter_safe_eval >/dev/null 2>&1; then
        crouter_safe_eval "$POST_STOP" "POST_STOP" || true
      elif [ "$POST_STOP" = '_crouter_internal_post_stop' ]; then
        if command -v crouter_internal_post_stop_cleanup >/dev/null 2>&1; then
          crouter_internal_post_stop_cleanup || true
        else
          if [ -n "${CROUTER_GATEWAY_PID:-}" ]; then
            case ${CROUTER_GATEWAY_PID} in
              *[!0-9]*|'') ;;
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
    exec 3<&- 2>/dev/null || true
    if command -v stop_reap_pid >/dev/null 2>&1; then
      stop_reap_pid "${KEYPOOL_PID:-}"
    elif [ -n "${KEYPOOL_PID:-}" ]; then
      case ${KEYPOOL_PID} in
        *[!0-9]*|'') ;;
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
        *[!0-9]*|'') ;;
        *) kill "${_cg_pid}" 2>/dev/null || true; wait "${_cg_pid}" 2>/dev/null || true ;;
      esac
    fi
    return 0
  }

  _crouter_launch_signal() {
    _crouter_pending_signal=$1
    [ -n "${_cg_pid:-}" ] || return 0
    _crouter_launch_cleanup
    exit "$_crouter_pending_signal"
  }

  trap '_crouter_launch_cleanup' EXIT
  trap '_crouter_launch_signal 130' INT
  trap '_crouter_launch_signal 143' TERM

  [ "$_crouter_pending_signal" -eq 0 ] || exit "$_crouter_pending_signal"
  if { true >&3; } 2>/dev/null; then
    info 'warn: fd 3 already open before launch_claude stdin capture'
  fi
  exec 3<&0
  env -i "$@" <&3 3<&- &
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
  trap - EXIT INT TERM
  _crouter_launch_cleanup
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
