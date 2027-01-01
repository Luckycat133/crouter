#!/bin/sh
# Provider loading; metadata and secrets remain separate.
provider_file() { printf '%s/%s.sh' "$PROVIDERS_DIR" "$1"; }
provider_registry_file() {
  [ -n "${STATE_DIR:-}" ] || return 1
  printf '%s/keypools/%s.tsv' "$STATE_DIR" "$1"
}
_append_provider_key() {
  _apk_var=$1 _apk_service=$2
  case $_apk_service in ''|.|..|*[!A-Za-z0-9._:@+-]*) die "invalid provider key service name" ;; esac
  case $_apk_var in
    PLAN_KEYS) _apk_current=${PLAN_KEYS:-} ;;
    API_KEYS) _apk_current=${API_KEYS:-} ;;
    AUTH_KEYS) _apk_current=${AUTH_KEYS:-} ;;
    PLUS_KEYS) _apk_current=${PLUS_KEYS:-} ;;
    *) die "invalid provider key surface" ;;
  esac
  case " $_apk_current " in *" $_apk_service "*) return 0 ;; esac
  _apk_current="${_apk_current:+$_apk_current }$_apk_service"
  case $_apk_var in
    PLAN_KEYS) PLAN_KEYS=$_apk_current ;; API_KEYS) API_KEYS=$_apk_current ;;
    AUTH_KEYS) AUTH_KEYS=$_apk_current ;; PLUS_KEYS) PLUS_KEYS=$_apk_current ;;
  esac
}
# Declarations are captured after the trusted provider source has evaluated,
# before merging registry rows. Key management must not re-parse shell text.
_normalize_key_refs() (
  set -f
  _nkr_out=
  for _nkr_service in $1; do
    case $_nkr_service in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._:@+-]*) exit 1 ;; esac
    [ "${#_nkr_service}" -le 256 ] || exit 1
    case " $_nkr_out " in *" $_nkr_service "*) continue ;; esac
    _nkr_out="${_nkr_out:+$_nkr_out }$_nkr_service"
  done
  printf '%s' "$_nkr_out"
)
_validate_key_surface_bindings() {
  case ${AUTH_MODE:-} in
    surfaces) _vks_first=$PLAN_KEYS _vks_second=$API_KEYS ;;
    keypool) _vks_first=$PLUS_KEYS _vks_second=$AUTH_KEYS ;;
    *) return 0 ;;
  esac
  for _vks_service in $_vks_first; do
    case " $_vks_second " in *" $_vks_service "*) die 'provider Keychain service is bound to multiple surfaces' ;; esac
  done
}
_load_provider_registry() {
  _lpr_file=$(provider_registry_file "$1") || return 0
  _lpr_dir=${_lpr_file%/*}
  if [ -L "$_lpr_dir" ] || { [ -e "$_lpr_dir" ] && [ ! -d "$_lpr_dir" ]; }; then
    die 'invalid key registry directory'
  fi
  [ -e "$_lpr_file" ] || [ -L "$_lpr_file" ] || return 0
  _lpr_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_lpr_node" ] || die 'key registry requires Node.js'
  _lpr_rows=$("$_lpr_node" "${LIB_DIR:-$ROOT_DIR/lib}/credential-registry.js" read "$_lpr_file") || die 'cannot read provider key registry'
  while IFS='	' read -r _lpr_surface _lpr_service; do
    [ -n "$_lpr_surface$_lpr_service" ] || continue
    case $_lpr_surface in
      plan) [ "${AUTH_MODE:-}" = surfaces ] && [ -n "${PLAN_URL:-}" ] || die "plan key without plan surface"; _append_provider_key PLAN_KEYS "$_lpr_service" ;;
      api) [ "${AUTH_MODE:-}" = surfaces ] && [ -n "${API_URL:-}" ] || die "API key without API surface"; _append_provider_key API_KEYS "$_lpr_service" ;;
      main) [ "${AUTH_MODE:-}" = keypool ] || die "legacy main key for non-keypool provider"; _append_provider_key AUTH_KEYS "$_lpr_service" ;;
      plus) [ "${AUTH_MODE:-}" = keypool ] && [ -n "${PLUS_URL:-}" ] || die "legacy plus key without plus surface"; _append_provider_key PLUS_KEYS "$_lpr_service" ;;
      *) die "provider registry contains unknown surface" ;;
    esac
  done <<EOF
$_lpr_rows
EOF
}
provider_disabled() {
  case " ${CROUTER_DISABLED_PROVIDERS:-} " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}
provider_names() {
  for f in "$PROVIDERS_DIR"/*.sh; do
    [ -f "$f" ] || continue
    f=${f##*/}; provider_disabled "${f%.sh}" && continue
    printf '%s\n' "${f%.sh}"
  done
}
load_provider() {
  _name=$1
  case $_name in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) die "invalid provider name" ;; esac
  _file=$(provider_file "$_name")
  [ -f "$_file" ] || die "unknown provider '$_name' (try: crouter list)"
  provider_disabled "$_name" && die "provider '$_name' is disabled in CROUTER_DISABLED_PROVIDERS"
  PROVIDER_NAME= PROVIDER_DESC= BASE_URL= MODEL=
  MODEL_OPUS= MODEL_SONNET= MODEL_HAIKU= MODEL_SUBAGENT= MODEL_ALIASES=
  CONTEXT_TOKENS= MAX_OUTPUT_TOKENS= CLIENT_OUTPUT_TOKENS= AUTO_COMPACT_TOKENS= MODEL_CONTEXT_OVERRIDES= MODEL_SELF_ROUTE_MODELS= MODEL_ENDPOINT_OVERRIDES= RUNTIME_CONTEXT_TOKENS=
  MODELS_DISCOVERY= MODELS_API_URL= MODELS_API_AUTH= MODELS_API_SURFACE= MODELS_AUTH_ORIGIN=
  MODELS_ACCOUNT_LIVE=
  PLAN_MODELS= API_MODELS= MODEL_ID_ALIASES= MODEL_LABEL_ALIASES= MODEL_BLOCKED_IDS= MODEL_BLOCKED_MESSAGE= MODEL_EFFORT_OVERRIDES=
  AUTH_MODE=none AUTH_REFERENCE= AUTH_KEYCHAIN_FALLBACK= _AUTH_SCHEME=
  EXTRA_ENV= PRE_START= POST_STOP= HEALTH_CHECK_URL= EFFORT= MODEL_SETUP= MODEL_SERVICE=
  AUTH_KEYS= PLUS_URL= PLUS_KEYS=
  PLAN_URL= PLAN_AUTH_TYPE= PLAN_KEY_ENV= PLAN_KEYS= PLAN_MODEL=
  PLAN_MODEL_OPUS= PLAN_MODEL_SONNET= PLAN_MODEL_HAIKU= PLAN_MODEL_SUBAGENT=
  API_KEYS= API_MODEL= API_MODEL_OPUS= API_MODEL_SONNET= API_MODEL_HAIKU= API_MODEL_SUBAGENT=
  ASSET_PROFILE= ASSET_PLUGIN_DIRS= ASSET_PLAN_PLUGIN_DIRS= ASSET_API_PLUGIN_DIRS=
  PROVIDER_MCP_CONFIG= PROVIDER_PLUGIN_DIRS= PROVIDER_ASSET_ENV= NATIVE_BACKEND= PASSTHROUGH_ENV=
  DEFAULT_URL= DEFAULT_AUTH_TYPE= DEFAULT_TOKEN_ENV= DEFAULT_TOKEN_ENV_FALLBACK=
  API_URL= API_AUTH_TYPE= API_KEY_ENV= API_KEY_REF=
  # Clear inherited export attributes too. A large private profile ID list
  # or plan must never become an accidental child environment variable.
  unset _LOCAL_MODEL_PLAN _LOCAL_LEGACY_MODEL_SETUP _LOCAL_REGISTERED_IDS _LOCAL_PROFILE_REVISION _LOCAL_LEGACY_MODELS
  _LOCAL_MODEL_PLAN= _LOCAL_LEGACY_MODEL_SETUP= _LOCAL_REGISTERED_IDS= _LOCAL_PROFILE_REVISION= _LOCAL_LEGACY_MODELS=
  . "$_file"
  case $_name in
    mlx-vlm|llama-cpp|splash|bonsai)
      command -v local_models_catalog >/dev/null 2>&1 || . "$ROOT_DIR/lib/local-models.sh"
      _LOCAL_LEGACY_MODEL_SETUP=$MODEL_SETUP
      MODEL_SETUP=local_model_plan
      local_models_catalog || die 'Could not read local model catalog'
      ;;
  esac
  _DECLARED_PLAN_KEYS= _DECLARED_API_KEYS= _DECLARED_AUTH_KEYS= _DECLARED_PLUS_KEYS=
  case $AUTH_MODE in
    surfaces)
      PLAN_KEYS=$(_normalize_key_refs "$PLAN_KEYS") || die 'invalid declared plan key service'
      API_KEYS=$(_normalize_key_refs "$API_KEYS") || die 'invalid declared API key service'
      _DECLARED_PLAN_KEYS=$PLAN_KEYS _DECLARED_API_KEYS=$API_KEYS
      ;;
    keypool)
      AUTH_KEYS=$(_normalize_key_refs "$AUTH_KEYS") || die 'invalid declared main key service'
      PLUS_KEYS=$(_normalize_key_refs "$PLUS_KEYS") || die 'invalid declared plus key service'
      _DECLARED_AUTH_KEYS=$AUTH_KEYS _DECLARED_PLUS_KEYS=$PLUS_KEYS
      ;;
  esac
  _load_provider_registry "$_name"
  _validate_key_surface_bindings
  # Runtime-owned catalog defaults for local/native backends. Do not replace
  # their installed model IDs with public-cloud marketing names.
  if [ -z "$MODELS_DISCOVERY" ]; then
    case $_name in
      bedrock|vertex|foundry) MODELS_DISCOVERY=native ;;
      antigravity|antigravity-claude|codex)
        MODELS_DISCOVERY=remote
        MODELS_API_URL="${BASE_URL%/}/v1/models"
        MODELS_API_AUTH=none MODELS_API_SURFACE=public ;;
      ollama)
        MODELS_DISCOVERY=remote
        MODELS_API_URL=${OLLAMA_MODELS_URL:-http://127.0.0.1:11434/v1/models}
        MODELS_API_AUTH=none MODELS_API_SURFACE=public ;;
      bonsai) MODELS_DISCOVERY=static ;;
    esac
  fi
  PROVIDER_NAME=${PROVIDER_NAME:-$_name}
  [ -n "$BASE_URL" ] || die "provider '$_name': BASE_URL is required"
  [ -n "$MODEL" ] || die "provider '$_name': MODEL is required"
  MODEL_OPUS=${MODEL_OPUS:-$MODEL}
  MODEL_SONNET=${MODEL_SONNET:-$MODEL}
  MODEL_HAIKU=${MODEL_HAIKU:-$MODEL}
  MODEL_SUBAGENT=${MODEL_SUBAGENT:-$MODEL_HAIKU}
}
is_surface_provider() { [ "${AUTH_MODE:-}" = surfaces ]; }

default_key_surface() {
  if ! is_surface_provider; then printf '%s\n' main
  elif [ -n "${PLAN_URL:-}" ]; then printf '%s\n' plan
  else printf '%s\n' api
  fi
}
resolve_model_id() {
  _rmi_model=$1
  # A deliberately registered public ID takes precedence over migration
  # aliases and retired preset names, without changing cloud resolution.
  case " ${_LOCAL_REGISTERED_IDS:-} " in *" $1 "*) printf '%s' "$1"; return 0 ;; esac
  # Labels are exact newline-delimited records. Keep the original space-separated
  # format for aliases that are themselves valid model IDs.
  case $1 in
    *' '*)
      while IFS='=' read -r _rmi_label _rmi_target; do
        [ "$_rmi_label" = "$1" ] || continue
        _rmi_model=$_rmi_target; break
      done <<EOF
${MODEL_LABEL_ALIASES:-}
EOF
      ;;
    *)
      for _rmi_pair in ${MODEL_ID_ALIASES:-}; do
        [ "${_rmi_pair%%=*}" = "$1" ] || continue
        _rmi_model=${_rmi_pair#*=}; break
      done
      ;;
  esac
  case $_rmi_model in ''|*[!A-Za-z0-9._:/@_\[\]-]*) die 'invalid model ID' ;; esac
  [ "${#_rmi_model}" -le 512 ] || die 'invalid model ID'
  for _rmi_blocked in ${MODEL_BLOCKED_IDS:-}; do
    [ "$_rmi_model" != "$_rmi_blocked" ] || die "${MODEL_BLOCKED_MESSAGE:-retired model ID; select a current model explicitly}"
  done
  printf '%s' "$_rmi_model"
}
apply_model_context_override() {
  _amco_model=$1
  for _amco_pair in ${MODEL_CONTEXT_OVERRIDES:-}; do
    _amco_name=${_amco_pair%%=*}
    [ "$_amco_name" = "$_amco_pair" ] && continue
    if [ "$_amco_model" = "$_amco_name" ]; then CONTEXT_TOKENS=${_amco_pair#*=}; return 0; fi
    case $_amco_name in *:) case $_amco_model in "$_amco_name"*) CONTEXT_TOKENS=${_amco_pair#*=}; return 0 ;; esac ;; esac
  done
}
apply_model_effort_override() {
  for _ameo_pair in ${MODEL_EFFORT_OVERRIDES:-}; do
    [ "${_ameo_pair%%=*}" = "$1" ] || continue
    EFFORT=${_ameo_pair#*=}; return 0
  done
}
apply_model_self_route() {
  if [ "${MODEL_SELF_ROUTE_MODELS:-}" != '*' ]; then
    _amsr_name=
    for _amsr_name in ${MODEL_SELF_ROUTE_MODELS:-}; do
      [ "$1" != "$_amsr_name" ] || break
    done
    [ "$1" = "$_amsr_name" ] || return 0
  fi
  MODEL_OPUS=$1 MODEL_SONNET=$1 MODEL_HAIKU=$1 MODEL_SUBAGENT=$1
}
# Preserve provider-defined tier specialization for its default. An explicitly
# selected alternate model uses a single-model mapping unless the user chooses
# to preserve provider tiers. Surface mapping follows the ORIGINAL logical IDs.
apply_model_tier_settings() {
  [ "$1" != "$MODEL" ] || return 0
  [ "${CROUTER_MODEL_TIER_MODE:-single}" != provider ] || return 0
  _amts_selected=$1
  _amts_plan=$_amts_selected _amts_api=$_amts_selected
  if [ "$_amts_selected" = "$MODEL_OPUS" ]; then
    _amts_plan=${PLAN_MODEL_OPUS:-${PLAN_MODEL:-$_amts_selected}}
    _amts_api=${API_MODEL_OPUS:-${API_MODEL:-$_amts_selected}}
  elif [ "$_amts_selected" = "$MODEL_SONNET" ]; then
    _amts_plan=${PLAN_MODEL_SONNET:-${PLAN_MODEL:-$_amts_selected}}
    _amts_api=${API_MODEL_SONNET:-${API_MODEL:-$_amts_selected}}
  elif [ "$_amts_selected" = "$MODEL_HAIKU" ]; then
    _amts_plan=${PLAN_MODEL_HAIKU:-${PLAN_MODEL:-$_amts_selected}}
    _amts_api=${API_MODEL_HAIKU:-${API_MODEL:-$_amts_selected}}
  elif [ "$_amts_selected" = "$MODEL_SUBAGENT" ]; then
    _amts_plan=${PLAN_MODEL_SUBAGENT:-${PLAN_MODEL:-$_amts_selected}}
    _amts_api=${API_MODEL_SUBAGENT:-${API_MODEL:-$_amts_selected}}
  fi
  MODEL=$_amts_selected MODEL_OPUS=$_amts_selected MODEL_SONNET=$_amts_selected
  MODEL_HAIKU=$_amts_selected MODEL_SUBAGENT=$_amts_selected
  if [ -n "$PLAN_URL" ]; then
    PLAN_MODEL=$_amts_plan PLAN_MODEL_OPUS=$_amts_plan PLAN_MODEL_SONNET=$_amts_plan
    PLAN_MODEL_HAIKU=$_amts_plan PLAN_MODEL_SUBAGENT=$_amts_plan
  fi
  if [ -n "$API_URL" ]; then
    API_MODEL=$_amts_api API_MODEL_OPUS=$_amts_api API_MODEL_SONNET=$_amts_api
    API_MODEL_HAIKU=$_amts_api API_MODEL_SUBAGENT=$_amts_api
  fi
}

# Resolve model policy once, before any startup hook can contact an upstream.
# The launcher and provider hooks consume these same frozen shell values.
build_launch_plan() {
  LAUNCH_MODEL=$(resolve_model_id "$1") || return 1
  if [ "$LAUNCH_MODEL" != "$MODEL" ]; then
    CONTEXT_TOKENS= MAX_OUTPUT_TOKENS= AUTO_COMPACT_TOKENS=
  fi
  if [ -n "$MODEL_SETUP" ]; then "$MODEL_SETUP" "$LAUNCH_MODEL" || return $?; fi
  # Provider policy supplies the static ceiling. Model-bound user settings
  # and fresh catalog limits may reduce it, but must never be raised by it.
  [ -n "${_LOCAL_MODEL_PLAN:-}" ] || apply_model_context_override "$LAUNCH_MODEL"
  if ! _lp_limits=$(model_state_limits "$PROVIDER_NAME" "$LAUNCH_MODEL" "${_remembered_revision:-}"); then
    if [ "${_bypass_auth:-0}" -eq 1 ] && [ "${_show_plan:-0}" -eq 0 ]; then _lp_limits=; else
      die "cannot read saved model limits for '$PROVIDER_NAME'; check the local model state and retry"
    fi
  fi
  IFS=' ' read -r _lp_context _lp_output _lp_catalog_context _lp_catalog_output LAUNCH_SELECTION_REVISION <<EOF
$_lp_limits
EOF
  [ -z "${_browse_revision:-}" ] || LAUNCH_SELECTION_REVISION=$_browse_revision
  if [ "${_lp_context:-0}" -gt 0 ] && { [ -z "$CONTEXT_TOKENS" ] || [ "$_lp_context" -lt "$CONTEXT_TOKENS" ]; }; then
    CONTEXT_TOKENS=$_lp_context
  fi
  if [ "${_lp_output:-0}" -gt 0 ] && { [ -z "$MAX_OUTPUT_TOKENS" ] || [ "$_lp_output" -lt "$MAX_OUTPUT_TOKENS" ]; }; then
    MAX_OUTPUT_TOKENS=$_lp_output
  fi
  if [ -n "${_LOCAL_MODEL_PLAN:-}" ]; then
    # A registered endpoint serves exactly its public ID, not the old
    # provider preset's other tiers, effort or directory cached limits.
    MODEL=$LAUNCH_MODEL MODEL_OPUS=$LAUNCH_MODEL MODEL_SONNET=$LAUNCH_MODEL
    MODEL_HAIKU=$LAUNCH_MODEL MODEL_SUBAGENT=$LAUNCH_MODEL
    _lp_catalog_context=0 _lp_catalog_output=0
  else
    apply_model_effort_override "$LAUNCH_MODEL"
    apply_model_tier_settings "$LAUNCH_MODEL"
    apply_model_self_route "$LAUNCH_MODEL"
  fi
  # A client request-budget fallback is separate from a model's output limit.
  # It must never send a native backend's -1/unlimited sentinel to Claude Code.
  case ${CLIENT_OUTPUT_TOKENS:-} in
    '') ;;
    0*|*[!0-9]*|??????????*) die 'invalid client output token budget' ;;
    *) [ "$CLIENT_OUTPUT_TOKENS" -le 100000000 ] || die 'invalid client output token budget' ;;
  esac
  # Unscoped values and inherited limits must not outlive the chosen model.
  for _lp_limit in "$CONTEXT_TOKENS" "$MAX_OUTPUT_TOKENS" "$AUTO_COMPACT_TOKENS"; do
    case $_lp_limit in ''|[1-9]|[1-9][0-9]*) ;; *) die 'invalid model token limit' ;; esac
    case $_lp_limit in *[!0-9]*|??????????*) die 'invalid model token limit' ;; esac
    [ "${_lp_limit:-1}" -le 100000000 ] || die 'invalid model token limit'
  done
  # Directory bounds are revalidated each time. Saving a default keeps the
  # model and local limits without turning a cache hint into unscoped state.
  if [ -n "$MAX_OUTPUT_TOKENS" ] && [ -n "$CONTEXT_TOKENS" ] && [ "$MAX_OUTPUT_TOKENS" -gt "$CONTEXT_TOKENS" ]; then
    MAX_OUTPUT_TOKENS=$CONTEXT_TOKENS
  fi
  LAUNCH_SAVED_CONTEXT=$CONTEXT_TOKENS LAUNCH_SAVED_OUTPUT=$MAX_OUTPUT_TOKENS
  if [ "${_lp_catalog_context:-0}" -gt 0 ] && { [ -z "$CONTEXT_TOKENS" ] || [ "$_lp_catalog_context" -lt "$CONTEXT_TOKENS" ]; }; then
    CONTEXT_TOKENS=$_lp_catalog_context
  fi
  if [ "${_lp_catalog_output:-0}" -gt 0 ] && { [ -z "$MAX_OUTPUT_TOKENS" ] || [ "$_lp_catalog_output" -lt "$MAX_OUTPUT_TOKENS" ]; }; then
    MAX_OUTPUT_TOKENS=$_lp_catalog_output
  fi
  if [ -n "$CONTEXT_TOKENS" ]; then
    if [ -n "$AUTO_COMPACT_TOKENS" ] && [ "$AUTO_COMPACT_TOKENS" -gt "$CONTEXT_TOKENS" ]; then AUTO_COMPACT_TOKENS=; fi
    if [ -n "$MAX_OUTPUT_TOKENS" ] && [ "$MAX_OUTPUT_TOKENS" -gt "$CONTEXT_TOKENS" ]; then MAX_OUTPUT_TOKENS=$CONTEXT_TOKENS; fi
  fi

  LAUNCH_SOURCE_URL=$BASE_URL
  [ -n "$MODEL_SERVICE" ] || [ -z "$PRE_START" ] || MODEL_SERVICE=$PROVIDER_NAME
  readonly LAUNCH_MODEL LAUNCH_SOURCE_URL CONTEXT_TOKENS MAX_OUTPUT_TOKENS CLIENT_OUTPUT_TOKENS AUTO_COMPACT_TOKENS EFFORT
  readonly LAUNCH_SAVED_CONTEXT LAUNCH_SAVED_OUTPUT LAUNCH_SELECTION_REVISION
  readonly MODEL MODEL_OPUS MODEL_SONNET MODEL_HAIKU MODEL_SUBAGENT MODEL_SERVICE
  readonly PLAN_MODEL PLAN_MODEL_OPUS PLAN_MODEL_SONNET PLAN_MODEL_HAIKU PLAN_MODEL_SUBAGENT
  readonly API_MODEL API_MODEL_OPUS API_MODEL_SONNET API_MODEL_HAIKU API_MODEL_SUBAGENT
  readonly ASSET_PROFILE ASSET_PLUGIN_DIRS ASSET_PLAN_PLUGIN_DIRS ASSET_API_PLUGIN_DIRS
}

show_launch_plan() {
  [ -n "$NODE_BIN" ] || die 'previewing a launch plan requires Node.js'
  _lp_ref=
  case $AUTH_MODE in
    env) _lp_ref="$AUTH_REFERENCE $AUTH_KEYCHAIN_FALLBACK" ;;
    keychain) _lp_ref=$AUTH_REFERENCE ;;
    keypool) _lp_ref="$AUTH_KEYS $PLUS_KEYS" ;;
  esac
  _lp_effort=$EFFORT _lp_effort_source=provider _lp_next=0
  for _lp_arg in "$@"; do
    if [ "$_lp_next" -eq 1 ]; then _lp_effort=$_lp_arg; _lp_next=0; continue; fi
    case $_lp_arg in
      --) break ;;
      --effort) _lp_effort= _lp_effort_source=caller _lp_next=1 ;;
      --effort=*) _lp_effort=${_lp_arg#*=} _lp_effort_source=caller ;;
    esac
  done
  LP_SOURCE="$LAUNCH_SOURCE_URL" LP_AUTH_MODE="$AUTH_MODE" LP_AUTH_REFS="$_lp_ref" \
  LP_TIER_OPUS="$MODEL_OPUS" LP_TIER_SONNET="$MODEL_SONNET" LP_TIER_HAIKU="$MODEL_HAIKU" LP_TIER_SUBAGENT="$MODEL_SUBAGENT" \
  LP_PLAN_URL="$PLAN_URL" LP_PLAN_REFS="$PLAN_KEY_ENV $PLAN_KEYS" \
  LP_API_URL="$API_URL" LP_API_REFS="$API_KEY_ENV $API_KEY_REF $API_KEYS" \
  LP_DEFAULT_URL="$DEFAULT_URL" LP_DEFAULT_REFS="$DEFAULT_TOKEN_ENV $DEFAULT_TOKEN_ENV_FALLBACK" \
  LP_EFFORT="$_lp_effort" LP_EFFORT_SOURCE="$_lp_effort_source" LP_NATIVE="$NATIVE_BACKEND" LP_SERVICE="$MODEL_SERVICE" \
  LP_CLIENT_OUTPUT_TOKENS="${CLIENT_OUTPUT_TOKENS:-}" \
  LP_ASSET_PROFILE="$ASSET_PROFILE" LP_PLUGINS="$ASSET_PLUGIN_DIRS" \
  LP_PLAN_PLUGINS="$ASSET_PLAN_PLUGIN_DIRS" LP_API_PLUGINS="$ASSET_API_PLUGIN_DIRS" \
  LP_ASSETS_ENABLED="${CROUTER_PROVIDER_ASSETS:-1}" LP_STRICT_MCP="${CROUTER_STRICT_PROVIDER_MCP:-1}" \
  LP_PAID_FALLBACK="${CROUTER_ALLOW_PAID_FALLBACK:-0}" LP_CROSS_MODEL_FALLBACK="${CROUTER_ALLOW_CROSS_MODEL_FALLBACK:-0}" \
    "$NODE_BIN" "$LIB_DIR/model-state.js" plan "$PROVIDER_NAME" "$LAUNCH_MODEL" "$CONTEXT_TOKENS" "$MAX_OUTPUT_TOKENS" "$AUTO_COMPACT_TOKENS"
}
# Legacy shell-only installations remain usable, but cannot silently read or
# overwrite a versioned record they lack Node.js to validate.
load_last_selected_model() {
  if [ -n "${NODE_BIN:-}" ] && [ -f "$LIB_DIR/model-state.js" ]; then
    "$NODE_BIN" "$LIB_DIR/model-state.js" remembered "$1" 2>/dev/null
    return $?
  fi
  . "${LIB_DIR:-$ROOT_DIR/lib}/state-lock.sh"
  _clsm_dir=$(_crouter_state_dir) || return 1
  _crouter_state_unlocked "$_clsm_dir" || return 1
  [ ! -e "$_clsm_dir/.selection-$1.lock" ] || return 1
  [ ! -e "$_clsm_dir/selection-$1.json" ] && [ ! -L "$_clsm_dir/selection-$1.json" ] || return 1
  _clsm_file=$_clsm_dir/last-model-$1
  _clsm_model=
  if [ -e "$_clsm_file" ] || [ -L "$_clsm_file" ]; then
    [ -f "$_clsm_file" ] && [ ! -L "$_clsm_file" ] || return 1
    _clsm_size=$(wc -c < "$_clsm_file") || return 1
    [ "$_clsm_size" -le 514 ] || return 1
    _clsm_model=$(cat "$_clsm_file" 2>/dev/null) || return 1
    case $_clsm_model in ''|*[!A-Za-z0-9._:/@_\[\]-]*) return 1 ;; esac
    # Without Node, don't ignore a known context ceiling.
    [ ! -e "$_clsm_dir/$1-context" ] && [ ! -L "$_clsm_dir/$1-context" ] || return 1
    _crouter_state_unlocked "$_clsm_dir" || return 1
  fi
  printf '%s\t%s' - "$_clsm_model"
}
remember_last_selected_model() {
  _rlsm_provider=$1 _rlsm_model=$2
  [ -n "$_rlsm_model" ] || return 0
  . "${LIB_DIR:-$ROOT_DIR/lib}/state-lock.sh"
  _rlsm_dir=$(_crouter_state_dir) || return 1
  _crouter_state_lock "$_rlsm_dir" || return 1
  if [ -e "$_rlsm_dir/selection-$_rlsm_provider.json" ] || [ -L "$_rlsm_dir/selection-$_rlsm_provider.json" ] ||
     [ -e "$_rlsm_dir/.selection-$_rlsm_provider.lock" ] || [ -e "$_rlsm_dir/$_rlsm_provider-context" ] || [ -L "$_rlsm_dir/$_rlsm_provider-context" ]; then
    _crouter_state_unlock; return 1
  fi
  _rlsm_lock=$_rlsm_dir/.model-state.lock
  _rlsm_target=$_rlsm_dir/last-model-$_rlsm_provider
  if [ -L "$_rlsm_target" ] || { [ -e "$_rlsm_target" ] && [ ! -f "$_rlsm_target" ]; }; then _crouter_state_unlock; return 1; fi
  if ! (umask 077; printf '%s\n' "$_rlsm_model" > "$_rlsm_lock/model.new"); then _crouter_state_unlock; return 1; fi
  if ! mv -f "$_rlsm_lock/model.new" "$_rlsm_target"; then _csl_preserve=1; return 1; fi
  _crouter_state_unlock
}
