#!/bin/sh
# Auth resolution, health checks, and the keypool proxy launcher.
# Sourced by bin/crouter. Functions only read these globals at call time:
# AUTH_MODE, AUTH_REFERENCE, PLUS_URL, PLUS_KEYS, AUTH_KEYS, BASE_URL, USER,
# PROVIDER_NAME, BIN_DIR, LIB_DIR, NODE_BIN, LOG_DIR, ROOT_DIR.

# ---------------------------------------------------------------------------
# Auth. The secret only ever lives in AUTH_TOKEN inside this process.
# ---------------------------------------------------------------------------
_kc_account() {
  printf '%s' "${USER:-${LOGNAME:-$(id -un)}}"
}

_kc_migration_exec() {
  [ -n "${ROOT_DIR:-}" ] && [ -f "$ROOT_DIR/.state/migration-credentials.json" ] || return 1
  _kme_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_kme_node" ] || return 1
  "$_kme_node" "${LIB_DIR:-$ROOT_DIR/lib}/device-migration.js" "$ROOT_DIR" "$1" "$2" 2>/dev/null
}

# Read a secret out of the macOS login Keychain. Prints nothing (non-zero rc)
# when the item or security(1) binary does not exist, so callers can treat
# "missing" as "empty" without forking account-lookup subshells on Linux.
kc_get() {
  # A fallback entry is an explicitly imported credential, including multiline
  # values that cannot pass through security(1)'s line-oriented password prompt.
  if _kc_migration_exec _get "$1"; then
    return 0
  fi
  command -v security >/dev/null 2>&1 || return 127
  security find-generic-password -a "$(_kc_account)" -s "$1" -w 2>/dev/null
}

# Presence checks retain metadata-only Keychain access (no ACL secret prompt).
kc_has() {
  if _kc_migration_exec _has "$1"; then
    return 0
  fi
  command -v security >/dev/null 2>&1 || return 127
  security find-generic-password -a "$(_kc_account)" -s "$1" >/dev/null 2>&1
}

read_env_first() {
  for _ref_var in "$@"; do
    [ -n "$_ref_var" ] || continue
    _ref_val=$(printenv "$_ref_var" 2>/dev/null || true)
    if [ -n "$_ref_val" ]; then
      printf '%s' "$_ref_val"
      return 0
    fi
  done
  return 1
}

resolve_default_account_token() {
  read_env_first "${DEFAULT_TOKEN_ENV:-}" "${DEFAULT_TOKEN_ENV_FALLBACK:-}" || true
}

resolve_explicit_api_token() {
  if read_env_first "${API_KEY_ENV:-}"; then
    return 0
  fi
  if [ -n "${API_KEY_REF:-}" ]; then
    kc_get "$API_KEY_REF" || true
  fi
}

resolve_mode_token() {
  case ${AUTH_MODE:-} in
    keychain)
      [ -z "${AUTH_REFERENCE:-}" ] || kc_get "$AUTH_REFERENCE" || true
      ;;
    env)
      if ! read_env_first "${AUTH_REFERENCE:-}" && [ -n "${AUTH_KEYCHAIN_FALLBACK:-}" ]; then
        kc_get "$AUTH_KEYCHAIN_FALLBACK" || true
      fi
      ;;
    *)
      return 1
      ;;
  esac
}

_eval_auth_command() {
  _cmd=$1
  [ -n "$_cmd" ] || return 1
  if [ "${CROUTER_ALLOW_AUTH_COMMAND:-0}" != "1" ]; then
    return 1
  fi
  case $_cmd in
    *';'*|*'&&'*|*'|'*|*'`'*|*'$('*|*'\\'*|*"$(printf '\n\r\t')"*) return 1 ;;
  esac
  eval "$_cmd"
}

_new_local_proxy_token() {
  "$NODE_BIN" -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
}

resolve_auth() {
  AUTH_TOKEN=
  case $AUTH_MODE in
    keychain)
      AUTH_TOKEN=$(resolve_mode_token)
      [ -n "$AUTH_TOKEN" ] || die "keychain item '$AUTH_REFERENCE' not found (provider '$PROVIDER_NAME')"
      ;;
    env)
      AUTH_TOKEN=$(resolve_mode_token)
      [ -n "$AUTH_TOKEN" ] || die "provider '$PROVIDER_NAME': no key in \$$AUTH_REFERENCE${AUTH_KEYCHAIN_FALLBACK:+ or keychain item '$AUTH_KEYCHAIN_FALLBACK'}"
      ;;
    command)
      AUTH_TOKEN=$(_eval_auth_command "$AUTH_REFERENCE") ||
        die "auth command failed (provider '$PROVIDER_NAME')"
      [ -n "$AUTH_TOKEN" ] || die "auth command returned empty output (provider '$PROVIDER_NAME')"
      ;;
    static)
      AUTH_TOKEN=$AUTH_REFERENCE
      ;;
    none|native)
      ;;
    *)
      die "provider '$PROVIDER_NAME': unsupported AUTH_MODE '$AUTH_MODE'"
      ;;
  esac
}

# Shared pool collector for optional env credential + Keychain reference list.
_auth_pool_dir=${LIB_DIR:-${ROOT_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}/lib}
if [ -f "$_auth_pool_dir/auth-pool.sh" ]; then
  . "$_auth_pool_dir/auth-pool.sh"
elif [ -f "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/auth-pool.sh" ]; then
  . "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/auth-pool.sh"
fi
unset _auth_pool_dir

# ---------------------------------------------------------------------------
# Legacy/custom dual-source providers: one preferred credential/endpoint is
# tried first, with an API credential as fallback. Both are declared through
# DEFAULT_*/API_* fields. Official Token Plan providers use AUTH_MODE=surfaces.
# ---------------------------------------------------------------------------
is_dual_source() {
  [ "${AUTH_MODE:-}" = surfaces ] && return 1
  [ -n "${DEFAULT_TOKEN_ENV:-}" ] || [ -n "${DEFAULT_TOKEN_ENV_FALLBACK:-}" ] ||
    [ -n "${API_KEY_ENV:-}" ] || [ -n "${API_KEY_REF:-}" ]
}

resolve_dual_source() {
  AUTH_TOKEN=""
  _AUTH_SCHEME="x-api-key"
  _DUAL_DEF_TOKEN=$(resolve_default_account_token)
  _DUAL_API_TOKEN=$(resolve_explicit_api_token)
  _DUAL_COUNT=0

  [ -n "$_DUAL_DEF_TOKEN" ] && _DUAL_COUNT=$((_DUAL_COUNT + 1))
  [ -n "$_DUAL_API_TOKEN" ] && _DUAL_COUNT=$((_DUAL_COUNT + 1))

  if [ -n "$_DUAL_DEF_TOKEN" ]; then
    AUTH_TOKEN="$_DUAL_DEF_TOKEN"
    [ -n "${DEFAULT_URL:-}" ] && BASE_URL="$DEFAULT_URL"
    _AUTH_SCHEME="${DEFAULT_AUTH_TYPE:-bearer}"
    return 0
  fi
  if [ -n "$_DUAL_API_TOKEN" ]; then
    AUTH_TOKEN="$_DUAL_API_TOKEN"
    [ -n "${API_URL:-}" ] && BASE_URL="$API_URL"
    _AUTH_SCHEME="${API_AUTH_TYPE:-x-api-key}"
    return 0
  fi
  die "no auth configured for dual-source provider '$PROVIDER_NAME' (set ${DEFAULT_TOKEN_ENV:-<default token env>} / ${API_KEY_ENV:-<api key env>}, or keychain ${API_KEY_REF:-<none>})"
}

# Front both surfaces with the local failover proxy so that a 401/402/403/429 on the
# preferred credential rotates to the API key mid-session (no restart needed).
start_dual_failover() {
  [ "${_DUAL_COUNT:-0}" -ge 2 ] || return 0
  if [ -z "$NODE_BIN" ]; then
    info "warn: node not found; dual-source failover disabled (using default account only)"
    return 0
  fi

  _cands=$(
    CR_DEFAULT_URL="${DEFAULT_URL:-$BASE_URL}" CR_DEFAULT_TYPE="${DEFAULT_AUTH_TYPE:-bearer}" CR_DEFAULT_TOKEN="$_DUAL_DEF_TOKEN" \
    CR_API_URL="${API_URL:-$BASE_URL}" CR_API_TYPE="${API_AUTH_TYPE:-x-api-key}" CR_API_KEY="$_DUAL_API_TOKEN" \
      "$NODE_BIN" "$LIB_DIR/route-build.js" dual-candidates
  )

  if ! _launch_keypool_proxy "$_cands"; then
    info "warn: dual-source failover proxy failed to start; using default account only"
    return 0
  fi
  info "auth: default account first, API key on 401/402/403/429 (local failover on $KEYPOOL_URL)"
}

# Which dual-source surfaces are currently usable. Prints e.g. "default+api",
# "default", "api", or nothing. Never prints the secrets themselves.
dual_source_state() {
  _s=""
  if [ -n "$(resolve_default_account_token)" ]; then
    _s="default"
  fi
  if read_env_first "${API_KEY_ENV:-}" >/dev/null ||
     { [ -n "${API_KEY_REF:-}" ] && kc_has "$API_KEY_REF" >/dev/null 2>&1; }; then
    _s="${_s:+$_s+}api"
  fi
  printf '%s' "$_s"
}

# Non-destructive availability check used by status/doctor (never prints secrets).
check_auth() {
  if is_dual_source; then
    [ -n "$(dual_source_state)" ]
    return $?
  fi
  if [ "${AUTH_MODE:-}" = surfaces ]; then
    [ -n "$(surface_state)" ]
    return $?
  fi
  case $AUTH_MODE in
    keychain)
      kc_has "$AUTH_REFERENCE" >/dev/null 2>&1
      ;;
    env)
      if read_env_first "$AUTH_REFERENCE" >/dev/null; then
        true
      elif [ -n "${AUTH_KEYCHAIN_FALLBACK:-}" ]; then
        kc_has "$AUTH_KEYCHAIN_FALLBACK" >/dev/null 2>&1
      else
        false
      fi ;;
    command)
      _v=$(_eval_auth_command "$AUTH_REFERENCE" 2>/dev/null) && [ -n "$_v" ] ;;
    static|none|native)
      true ;;
    keypool)
      _surface_available "" "${AUTH_KEYS:-}" ;;
    *)
      false ;;
  esac
}

check_health() {
  [ -n "${HEALTH_CHECK_URL:-}" ] || return 2
  curl -fsS --max-time 3 "$HEALTH_CHECK_URL" >/dev/null 2>&1
}

# Which dual-source surfaces are currently usable. Prints e.g. "default+api",
# "default", "api", or nothing. Never prints the secrets themselves.
dual_source_state() {
  _s=""
  if [ -n "$(resolve_default_account_token)" ]; then
    _s="default"
  fi
  if read_env_first "${API_KEY_ENV:-}" >/dev/null ||
     { [ -n "${API_KEY_REF:-}" ] && kc_has "$API_KEY_REF" >/dev/null 2>&1; }; then
    _s="${_s:+$_s+}api"
  fi
  printf '%s' "$_s"
}

# Non-destructive availability check used by status/doctor (never prints secrets).
check_auth() {
  if is_dual_source; then
    [ -n "$(dual_source_state)" ]
    return $?
  fi
  if [ "${AUTH_MODE:-}" = surfaces ]; then
    [ -n "$(surface_state)" ]
    return $?
  fi
  case $AUTH_MODE in
    keychain)
      kc_has "$AUTH_REFERENCE" >/dev/null 2>&1
      ;;
    env)
      if read_env_first "$AUTH_REFERENCE" >/dev/null; then
        true
      elif [ -n "${AUTH_KEYCHAIN_FALLBACK:-}" ]; then
        kc_has "$AUTH_KEYCHAIN_FALLBACK" >/dev/null 2>&1
      else
        false
      fi ;;
    command)
      _v=$(_eval_auth_command "$AUTH_REFERENCE" 2>/dev/null) && [ -n "$_v" ] ;;
    static|none|native)
      true ;;
    keypool)
      _surface_available "" "${AUTH_KEYS:-}" ;;
    *)
      false ;;
  esac
}

check_health() {
  [ -n "${HEALTH_CHECK_URL:-}" ] || return 2
  curl -fsS --max-time 3 "$HEALTH_CHECK_URL" >/dev/null 2>&1
}
