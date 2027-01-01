#!/bin/sh
# Provider-specific MCP and skill activation. The secret-bearing profile is
# owned by one private directory; caller-supplied paths are never cleanup state.
_asset_owned_dir= _asset_owned_dir_id= _asset_owned_file= _asset_owned_file_id=

_asset_file_identity() {
  [ ! -L "$1" ] || return 1
  if [ "$(uname -s 2>/dev/null)" = Darwin ]; then
    stat -f '%d:%i:%l' "$1" 2>/dev/null
  else
    stat -c '%d:%i:%h' -- "$1" 2>/dev/null
  fi
}
_asset_dir_identity() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  _adi_id=$(_asset_file_identity "$1") || return 1
  # A directory's link count can change when a session creates a child.
  printf '%s' "${_adi_id%:*}"
}
_asset_regular_identity() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  _ari_id=$(_asset_file_identity "$1") || return 1
  case $_ari_id in *:1) printf '%s' "$_ari_id" ;; *) return 1 ;; esac
}
_asset_mode() {
  [ ! -L "$1" ] || return 1
  if [ "$(uname -s 2>/dev/null)" = Darwin ]; then stat -f '%Lp' "$1" 2>/dev/null
  else stat -c '%a' -- "$1" 2>/dev/null; fi
}
cleanup_provider_assets() {
  if [ -n "${_asset_owned_dir:-}" ] && [ -n "${_asset_owned_dir_id:-}" ]; then
    _aca_dir_id=$(_asset_dir_identity "$_asset_owned_dir") || _aca_dir_id=
    if [ "$_aca_dir_id" = "$_asset_owned_dir_id" ]; then
      if [ -e "$_asset_owned_file" ] || [ -L "$_asset_owned_file" ]; then
        _aca_file_id=$(_asset_regular_identity "$_asset_owned_file") || _aca_file_id=
        if [ -n "$_aca_file_id" ] && { [ -z "$_asset_owned_file_id" ] || [ "$_aca_file_id" = "$_asset_owned_file_id" ]; }; then
          rm -f -- "$_asset_owned_file" || printf '%s\n' 'crouter: could not remove owned MCP config' >&2
        else
          printf '%s\n' 'crouter: MCP config identity changed; left untouched' >&2
        fi
      fi
      # No recursive removal: an unexpected replacement or sibling is not
      # session-owned merely because its pathname is in this directory.
      rmdir "$_asset_owned_dir" 2>/dev/null || printf '%s\n' 'crouter: MCP session directory was not empty; left untouched' >&2
    else
      printf '%s\n' 'crouter: MCP session directory identity changed; left untouched' >&2
    fi
  fi
  _asset_owned_dir= _asset_owned_dir_id= _asset_owned_file= _asset_owned_file_id=
  PROVIDER_MCP_CONFIG= PROVIDER_PLUGIN_DIRS= PROVIDER_ASSET_ENV=
}

_asset_validated_plugins() (
  set -f
  IFS='
'
  _avp_seen=
  for _avp_dir in $1; do
    [ -d "$_avp_dir" ] || { printf 'crouter: provider asset plugin not found: %s\n' "$_avp_dir" >&2; return 1; }
    case "
$_avp_seen
" in *"
$_avp_dir
"*) continue ;; esac
    _avp_seen="${_avp_seen}${_avp_seen:+
}$_avp_dir"
  done
  printf '%s' "$_avp_seen"
)

prepare_provider_assets() {
  cleanup_provider_assets
  [ "${CROUTER_PROVIDER_ASSETS:-1}" != 0 ] || return 0

  _asset_plan_token=${_PLAN_FIRST_TOKEN:-} _asset_api_token=${_API_FIRST_TOKEN:-}
  if [ "${AUTH_MODE:-}" = surfaces ]; then
    [ -n "${PLAN_URL:-}" ] || _asset_plan_token=
    [ -n "${API_URL:-}" ] || _asset_api_token=
  elif [ -n "${AUTH_MODE:-}" ]; then
    _asset_plan_token= _asset_api_token=
  fi
  _asset_plugins=${ASSET_PLUGIN_DIRS:-}
  if [ -n "$_asset_plan_token" ] && [ -n "${ASSET_PLAN_PLUGIN_DIRS:-}" ]; then
    _asset_plugins="${_asset_plugins}${_asset_plugins:+
}$ASSET_PLAN_PLUGIN_DIRS"
  fi
  if [ -n "$_asset_api_token" ] && [ -n "${ASSET_API_PLUGIN_DIRS:-}" ]; then
    _asset_plugins="${_asset_plugins}${_asset_plugins:+
}$ASSET_API_PLUGIN_DIRS"
  fi
  if [ -n "$_asset_plugins" ]; then
    PROVIDER_PLUGIN_DIRS=$(_asset_validated_plugins "$_asset_plugins") || die 'provider plugin validation failed'
  fi

  _asset_profile=${ASSET_PROFILE:-}
  if [ -z "$_asset_profile" ] && [ "${AUTH_MODE:-}" = surfaces ]; then _asset_profile=empty; fi
  [ -n "$_asset_profile" ] || return 0
  case $_asset_profile in *[!a-z0-9-]*) die 'invalid provider MCP profile name' ;; esac
  [ -n "${NODE_BIN:-}" ] || die "node not found; cannot render provider MCP profile '$_asset_profile'"

  _asset_tmp_root=$(CDPATH= cd -- "${TMPDIR:-/tmp}" && pwd -P) || die 'invalid provider MCP temporary directory'
  _asset_owned_dir=$(umask 077 && mktemp -d "$_asset_tmp_root/crouter-mcp.XXXXXX") || die "failed to create provider MCP profile '$_asset_profile'"
  _asset_owned_file="$_asset_owned_dir/config.json"
  _asset_owned_dir_id=$(_asset_dir_identity "$_asset_owned_dir") || die 'cannot verify private MCP session directory'
  chmod 700 "$_asset_owned_dir" || { cleanup_provider_assets; die 'cannot protect MCP session directory'; }
  CR_ASSET_DIR_ID="$_asset_owned_dir_id" CR_PLAN_TOKEN="$_asset_plan_token" CR_API_TOKEN="$_asset_api_token" \
  CR_TENCENT_MCP_URL="${TENCENT_MCP_URL:-}" \
  CR_QINIU_MCP_URLS="${QINIU_MCP_URLS:-}" \
    "$NODE_BIN" "$LIB_DIR/provider-assets.js" render "$_asset_profile" "$_asset_owned_file" || {
      cleanup_provider_assets
      die "failed to render provider MCP profile '$_asset_profile'"
    }
  _asset_owned_file_id=$(_asset_regular_identity "$_asset_owned_file") || {
    cleanup_provider_assets; die 'cannot verify rendered MCP profile';
  }
  if [ "$(_asset_dir_identity "$_asset_owned_dir")" != "$_asset_owned_dir_id" ] ||
     [ "$(_asset_mode "$_asset_owned_dir")" != 700 ] || [ "$(_asset_mode "$_asset_owned_file")" != 600 ]; then
    cleanup_provider_assets; die 'cannot verify private MCP profile permissions or ownership'
  fi
  # The renderer creates a mode-600 file exclusively; its identity, not a
  # caller-provided pathname, is what later cleanup is allowed to remove.
  PROVIDER_MCP_CONFIG=$_asset_owned_file

  case $_asset_profile in
    minimax)
      if [ -n "$_asset_plan_token" ]; then
        PROVIDER_ASSET_ENV="MINIMAX_API_KEY=$_asset_plan_token
MINIMAX_REGION=cn"
      fi ;;
    dashscope)
      if [ -n "$_asset_plan_token" ]; then
        PROVIDER_ASSET_ENV="CROUTER_DASHSCOPE_TOKEN_PLAN_KEY=$_asset_plan_token"
      fi ;;
  esac
}
