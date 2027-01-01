#!/bin/sh
# Resolve the binding from non-secret configuration. The catalog command and
# every passive cache reader use the same directory and Messages endpoints.
catalog_binding() {
  _cat_mode=${MODELS_DISCOVERY:-auto} _cat_auth=${MODELS_API_AUTH:-none}
  _cat_surface=${MODELS_API_SURFACE:-public} _cat_source=$BASE_URL
  _cat_env= _cat_refs=
  [ -z "${NATIVE_BACKEND:-}" ] || _cat_mode=native
  case $_cat_surface in
    api) _cat_source=${API_URL:-$BASE_URL}; _cat_env=${API_KEY_ENV:-}; _cat_refs="${API_KEYS:-} ${API_KEY_REF:-}" ;;
    plan) _cat_source=${PLAN_URL:-$BASE_URL}; _cat_env=${PLAN_KEY_ENV:-}; _cat_refs=${PLAN_KEYS:-} ;;
    auth)
      case $AUTH_MODE in
        env) _cat_env=${AUTH_REFERENCE:-}; _cat_refs=${AUTH_KEYCHAIN_FALLBACK:-} ;;
        keychain) _cat_refs=${AUTH_REFERENCE:-} ;;
      esac ;;
  esac
}
_catalog_command() {
  catalog_binding
  _cat_live=${MODELS_ACCOUNT_LIVE:-}
  _cat_api_url=${MODELS_API_URL:-}
  if [ -z "$_cat_api_url" ] && [ "$_cat_live" = 1 ]; then
    case $_cat_source in
      http://127.0.0.1:*) _cat_api_url="${_cat_source%/}/v1/models"; _cat_auth=none ;;
      http://127.0.0.1) _cat_api_url="${_cat_source}/v1/models"; _cat_auth=none ;;
    esac
  fi
  CR_ACCOUNT_LIVE_NETWORK="${CR_ACCOUNT_LIVE_NETWORK:-1}" \
  CR_PROVIDER="$PROVIDER_NAME" CR_LOCAL_PROFILE_REVISION="${_LOCAL_PROFILE_REVISION:-}" CR_CATALOG_SOURCE_URL="$_cat_source" CR_CATALOG_KEY_ENV="$_cat_env" CR_MODEL_BLOCKED="$MODEL_BLOCKED_IDS" \
  CR_MODELS_ACCOUNT_LIVE="$_cat_live" CR_MODELS_AUTH_ORIGIN="${MODELS_AUTH_ORIGIN:-}" \
  CR_CATALOG_PASSIVE_MATCH="${_cat_cache_match:-1}" CR_CATALOG_PASSIVE_EXCLUDED="${_cat_cache_excluded:-}" \
  CR_MODELS_DISCOVERY="$_cat_mode" CR_MODELS_API_URL="$_cat_api_url" \
  CR_MODELS_API_AUTH="$_cat_auth" CR_MODELS_API_SURFACE="$_cat_surface" \
    "$@"
}
catalog_exec() ( _catalog_command "$@" )
# Passive consumers do not decrypt credentials. A known environment key may
# prove an account-bound cache; other possible credentials/endpoints cannot
# be treated as the same account. Ask only presence for a pooled reference.
_catalog_no_present_refs() (
  set -f
  for _cnpr_ref in $1; do
    if kc_has "$_cnpr_ref" >/dev/null 2>&1; then return 1; else [ "$?" -eq 1 ] || return 1; fi
  done
)
_catalog_candidate_matches() {
  [ "${2%/}" = "${_cat_source%/}" ] || return 1
  if [ "$_cat_auth" = none ] && [ "$_cat_surface" = public ]; then return 0; fi
  [ "$1" = "$_cat_surface" ] || return 1
  if [ "$_cat_auth" != none ]; then _catalog_no_present_refs "$3" || return 1; fi
}
_catalog_passive_scope() (
  catalog_binding
  case $_cat_mode in static|native) return 0 ;; esac
  [ "${MODELS_ACCOUNT_LIVE:-}" != 1 ] || return 1
  if is_surface_provider; then
    _cps_plan=1
    if [ -n "$PLAN_URL" ]; then
      _cps_plan=0; _surface_available "$PLAN_KEY_ENV" "$PLAN_KEYS" 1 || _cps_plan=$?
      [ "$_cps_plan" -ne 2 ] || return 1
      if [ "$_cps_plan" -eq 0 ]; then _catalog_candidate_matches plan "$PLAN_URL" "$PLAN_KEYS" || return 1; fi
    fi
    if [ -n "$API_URL" ] && { [ "$_cps_plan" -eq 1 ] || [ "${CROUTER_ALLOW_PAID_FALLBACK:-0}" = 1 ]; }; then
      _cps_api=0; _surface_available "$API_KEY_ENV" "$API_KEYS" 1 || _cps_api=$?
      [ "$_cps_api" -ne 2 ] || return 1
      if [ "$_cps_api" -eq 0 ]; then _catalog_candidate_matches api "$API_URL" "$API_KEYS" || return 1; fi
    fi
    return 0
  fi
  if is_dual_source; then
    _cps_default=0; read_env_first "${DEFAULT_TOKEN_ENV:-}" "${DEFAULT_TOKEN_ENV_FALLBACK:-}" >/dev/null || _cps_default=$?
    [ "$_cps_default" -ne 2 ] || return 1
    if [ "$_cps_default" -eq 0 ]; then _catalog_candidate_matches default "${DEFAULT_URL:-$BASE_URL}" '' || return 1; fi
    _cps_api=0; _surface_available "${API_KEY_ENV:-}" "${API_KEY_REF:-}" || _cps_api=$?
    [ "$_cps_api" -ne 2 ] || return 1
    if [ "$_cps_api" -eq 0 ]; then _catalog_candidate_matches api "${API_URL:-$BASE_URL}" '' || return 1; fi
    return 0
  fi
  case $AUTH_MODE in
    keypool)
      # No main/plus pool secret is passively verifiable. Public catalogs
      # remain usable only when configured possible endpoints agree.
      [ "$_cat_auth" = none ] || return 1
      _catalog_candidate_matches auth "$BASE_URL" '' || return 1
      if [ -n "$PLUS_URL" ] && [ -n "$PLUS_KEYS" ]; then
        _cps_plus=0; _surface_available '' "$PLUS_KEYS" 1 || _cps_plus=$?
        [ "$_cps_plus" -ne 2 ] || return 1
        if [ "$_cps_plus" -eq 0 ]; then _catalog_candidate_matches plan "$PLUS_URL" '' || return 1; fi
      fi ;;
    env|keychain|command|static) _catalog_candidate_matches auth "$BASE_URL" '' || return 1 ;;
    none) _catalog_candidate_matches public "$BASE_URL" '' || return 1 ;;
    *) return 1 ;;
  esac
)
_catalog_mapped_row() {
  if [ -n "$2" ] && [ "$1" != "$2" ]; then printf '%s\n' "$1"; fi
}
_catalog_mapped_rows() (
  catalog_binding
  [ "$AUTH_MODE" = surfaces ] || return 0
  # The declared logical name may route to a different upstream ID. Even
  # a matching account/endpoint cannot attach that other ID's directory caps.
  case $_cat_surface in public|plan)
    _catalog_mapped_row "$MODEL" "$PLAN_MODEL"
    _catalog_mapped_row "$MODEL_OPUS" "${PLAN_MODEL_OPUS:-$PLAN_MODEL}"
    _catalog_mapped_row "$MODEL_SONNET" "${PLAN_MODEL_SONNET:-$PLAN_MODEL}"
    _catalog_mapped_row "$MODEL_HAIKU" "${PLAN_MODEL_HAIKU:-$PLAN_MODEL}"
    _catalog_mapped_row "$MODEL_SUBAGENT" "${PLAN_MODEL_SUBAGENT:-$PLAN_MODEL}" ;;
  esac
  case $_cat_surface in public|api)
    _catalog_mapped_row "$MODEL" "$API_MODEL"
    _catalog_mapped_row "$MODEL_OPUS" "${API_MODEL_OPUS:-$API_MODEL}"
    _catalog_mapped_row "$MODEL_SONNET" "${API_MODEL_SONNET:-$API_MODEL}"
    _catalog_mapped_row "$MODEL_HAIKU" "${API_MODEL_HAIKU:-$API_MODEL}"
    _catalog_mapped_row "$MODEL_SUBAGENT" "${API_MODEL_SUBAGENT:-$API_MODEL}" ;;
  esac
)
catalog_passive_exec() (
  _cat_cache_match=0 _cat_cache_excluded=
  # No cache when observed means no cache for this invocation either: a
  # concurrent writer must not introduce an unverified binding after this check.
  _cat_cache_file="${XDG_STATE_HOME:-${HOME:-}/.local/state}/crouter/models-$PROVIDER_NAME.json"
  if [ -f "$_cat_cache_file" ] && _catalog_passive_scope; then
    _cat_cache_match=1
    _cat_cache_excluded=$(_catalog_mapped_rows)
  fi
  catalog_exec "$@"
)
# Only an explicit directory operation resolves a dedicated Keychain token.
catalog_run() {
  [ -n "$NODE_BIN" ] || die 'model catalog requires Node.js'
  catalog_binding
  set -f
  _cat_token= _cat_cache_match=1 _cat_cache_excluded=
  _cat_metadata_only=0
  for _cat_arg in "$@"; do
    case $_cat_arg in
      --provider|--provider=*) die 'catalog provider is already selected' ;;
      --current|--help|-h) _cat_metadata_only=1 ;;
    esac
  done
  if [ "$_cat_metadata_only" -eq 0 ] && [ "$_cat_auth" != none ] && [ "$_cat_mode" != static ] && [ "$_cat_mode" != native ]; then
    case $_cat_surface in api|plan|auth) ;; *) die 'authenticated catalog must declare a credential surface' ;; esac
  fi
  if [ "$_cat_metadata_only" -eq 0 ] && [ "$_cat_mode" != static ] && [ "$_cat_mode" != native ] && [ "$_cat_auth" != none ] &&
     catalog_exec "$NODE_BIN" "$LIB_DIR/catalog-scope.js" validate-binding; then
    [ -z "$_cat_env" ] || { _cat_rc=0; _cat_token=$(read_env_first "$_cat_env") || _cat_rc=$?; [ "$_cat_rc" -ne 2 ] || die 'invalid catalog credential'; }
    if [ -z "$_cat_token" ]; then
      for _cat_ref in $_cat_refs; do
        _cat_token=$(_resolve_keychain_token "$_cat_ref") || die 'catalog credential unavailable or invalid; check Keychain'
        [ -z "$_cat_token" ] || break
      done
    fi
  fi
  CR_CATALOG_TOKEN="$_cat_token" \
  CR_APPLY_SELECTION="$BIN_DIR/crouter" \
  CR_STATIC_MODELS="${_LOCAL_LEGACY_MODELS:-${MODEL:-} ${MODEL_OPUS:-} ${MODEL_SONNET:-} ${MODEL_HAIKU:-} ${MODEL_SUBAGENT:-} ${MODEL_ALIASES:-}}" \
    _catalog_command exec "$NODE_BIN" "$BIN_DIR/crouter-models" --provider "$PROVIDER_NAME" "$@"
}
# A directly signalled dispatcher must reap its picker before returning to
# the terminal. Command substitution alone left the Node reader (and raw
# mode) alive after the parent exited. This file is only an owned bounded
# model-ID result, never a credential or an input/configuration file.
_catalog_pick_identity() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  if [ "$(uname -s)" = Darwin ]; then stat -f '%d:%i:%l' "$1" 2>/dev/null
  else stat -c '%d:%i:%h' -- "$1" 2>/dev/null; fi
}
_catalog_pick_dir_identity() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  if [ "$(uname -s)" = Darwin ]; then stat -f '%d:%i' "$1" 2>/dev/null
  else stat -c '%d:%i' -- "$1" 2>/dev/null; fi
}
_catalog_pick_stop() {
  [ -n "$_catalog_pick_pid" ] || return 0
  # A signal just after wait must not signal a reused, unrelated PID. This
  # helper only acts on the still-attached direct child of this dispatcher.
  _catalog_pick_parent=$(LC_ALL=C command -p ps -p "$_catalog_pick_pid" -o ppid= 2>/dev/null | tr -d '[:space:]')
  [ "$_catalog_pick_parent" = "$$" ] || return 0
  kill -TERM "$_catalog_pick_pid" 2>/dev/null || true
}
_catalog_pick_signal() {
  [ "$_catalog_pick_pending" -ne 0 ] || _catalog_pick_pending=$1
  _catalog_pick_stop
}
_catalog_pick_traps() {
  trap '_catalog_pick_signal 130' INT
  trap '_catalog_pick_signal 143' TERM
  trap '_catalog_pick_signal 129' HUP
}
catalog_pick() {
  _catalog_pick_dir= _catalog_pick_dir_id= _catalog_pick_file= _catalog_pick_id=
  _catalog_pick_pid= _catalog_pick_pending=0 _catalog_pick_rc=0
  _catalog_pick_traps
  _catalog_pick_dir=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-pick.XXXXXX") || _catalog_pick_rc=1
  if [ "$_catalog_pick_rc" -eq 0 ]; then
    _catalog_pick_dir_id=$(_catalog_pick_dir_identity "$_catalog_pick_dir") || _catalog_pick_rc=1
    _catalog_pick_file=$_catalog_pick_dir/model
    if [ "$_catalog_pick_rc" -eq 0 ]; then
      if (umask 077; set -C; : >"$_catalog_pick_file"); then
        _catalog_pick_id=$(_catalog_pick_identity "$_catalog_pick_file") || _catalog_pick_rc=1
        case $_catalog_pick_id in *:1) ;; *) _catalog_pick_rc=1 ;; esac
      else _catalog_pick_rc=1; fi
    fi
  fi
  if [ "$_catalog_pick_rc" -eq 0 ] && [ "$_catalog_pick_pending" -eq 0 ]; then
    # Save the caller's actual stdin before making an asynchronous list;
    # POSIX otherwise supplies /dev/null. The child execs the Node picker.
    exec 3<&0
    catalog_run "$@" <&3 3<&- >"$_catalog_pick_file" &
    _catalog_pick_pid=$!
    exec 3<&-
    [ "$_catalog_pick_pending" -eq 0 ] || _catalog_pick_stop
    wait "$_catalog_pick_pid" || _catalog_pick_rc=$?
    if [ "$_catalog_pick_pending" -ne 0 ]; then
      # wait itself can be interrupted before its child actually exits.
      # Reap the registered direct child after cooperative TTY restoration.
      trap '' INT TERM HUP
      wait "$_catalog_pick_pid" 2>/dev/null || true
      _catalog_pick_pid=
      _catalog_pick_traps
    else _catalog_pick_pid=; fi
  fi
  # Retain cancellation through result retirement; never claim or remove a
  # replacement at the same pathname. No recursive removal is necessary.
  if [ -n "$_catalog_pick_dir_id" ] &&
     [ "$(_catalog_pick_dir_identity "$_catalog_pick_dir")" = "$_catalog_pick_dir_id" ]; then
    if [ -n "$_catalog_pick_id" ] &&
       [ "$(_catalog_pick_identity "$_catalog_pick_file")" = "$_catalog_pick_id" ]; then
      if [ "$_catalog_pick_rc" -eq 0 ] && [ "$_catalog_pick_pending" -eq 0 ]; then
        _catalog_pick_size=$(wc -c <"$_catalog_pick_file") || _catalog_pick_rc=1
        if [ "$_catalog_pick_rc" -eq 0 ] && [ "$_catalog_pick_size" -le 512 ]; then
          _main_model=$(cat -- "$_catalog_pick_file") || _catalog_pick_rc=1
        else _catalog_pick_rc=1; fi
      fi
      rm -f -- "$_catalog_pick_file" || _catalog_pick_rc=1
    elif [ "$_catalog_pick_rc" -eq 0 ]; then _catalog_pick_rc=1; fi
    rmdir "$_catalog_pick_dir" 2>/dev/null || _catalog_pick_rc=1
  elif [ "$_catalog_pick_rc" -eq 0 ]; then _catalog_pick_rc=1; fi
  if [ "$_catalog_pick_pending" -ne 0 ]; then _catalog_pick_rc=$_catalog_pick_pending; fi
  trap - INT TERM HUP
  return "$_catalog_pick_rc"
}

model_state_limits() {
  if [ -z "$NODE_BIN" ] || [ ! -f "$LIB_DIR/model-state.js" ]; then
    . "${LIB_DIR:-$ROOT_DIR/lib}/state-lock.sh"
    _msl_dir=$(_crouter_state_dir) || return 1
    _crouter_state_unlocked "$_msl_dir" || return 1
    [ ! -e "$_msl_dir/selection-$1.json" ] && [ ! -L "$_msl_dir/selection-$1.json" ] && [ ! -e "$_msl_dir/$1-context" ] && [ ! -L "$_msl_dir/$1-context" ] || return 1
    return 0
  fi
  catalog_passive_exec "$NODE_BIN" "$LIB_DIR/model-state.js" limits "$1" "$2" "${3:-}" 2>/dev/null
}
# JSON metadata for the interactive home. Presence tests never read key values.
cmd_inventory() {
  [ -n "$NODE_BIN" ] || die 'interactive home requires Node.js'
  _inv_profile_revision= _inv_last_rc=0
  for _inv_name in $(provider_names); do
    case $_inv_name in
      mlx-vlm|llama-cpp|splash|bonsai)
        command -v local_models_revision >/dev/null 2>&1 || . "$LIB_DIR/local-models.sh"
        [ -n "$_inv_profile_revision" ] || _inv_profile_revision=$(local_models_revision) || die 'Invalid local model profile snapshot'
        ;;
    esac
    if (
      _LOCAL_EXPECTED_REVISION=$_inv_profile_revision
      load_provider "$_inv_name"
      # A read-only home must not execute a credential-producing command,
      # even when the user enabled that command for an explicit launch.
      CROUTER_METADATA_PASSIVE=1
      _inv_auth_refs=
      case "$AUTH_MODE" in
        env) _inv_auth_refs=${AUTH_KEYCHAIN_FALLBACK:-} ;;
        keychain) _inv_auth_refs=${AUTH_REFERENCE:-} ;;
        keypool) _inv_auth_refs=${AUTH_KEYS:-} ;;
      esac
      CR_NAME="$PROVIDER_NAME" CR_DESC="$PROVIDER_DESC" CR_STATUS="$(provider_status)" \
      CR_MODEL="$MODEL" CR_MODELS="${_LOCAL_LEGACY_MODELS:-$MODEL $MODEL_OPUS $MODEL_SONNET $MODEL_HAIKU $MODEL_SUBAGENT $MODEL_ALIASES}" \
      CR_HAS_PLAN="${PLAN_URL:+1}" CR_HAS_API="${API_URL:+1}" CR_AUTH_MODE="$AUTH_MODE" \
      CR_KEYS_PLAN="$PLAN_KEYS" CR_KEYS_API="$API_KEYS" \
      CR_KEYS_AUTH="$_inv_auth_refs" \
        catalog_passive_exec "$NODE_BIN" "$LIB_DIR/catalog-inventory.js"
    ); then _inv_last_rc=0
    else
      _inv_last_rc=$?
      # A local snapshot must never disappear silently from a mixed
      # inventory. Keep the prior behavior of unrelated remote sources.
      case $_inv_name in mlx-vlm|llama-cpp|splash|bonsai) return "$_inv_last_rc" ;; esac
    fi
  done
  return "$_inv_last_rc"
}
