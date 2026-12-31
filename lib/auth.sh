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

# Credential lookup exits: 0 present, 1 confirmed absent (including a host
# without security), 2 unavailable/corrupt/denied. Only absence may select a
# fallback. Do not silently ignore a broken portable credential store.
_kc_migration_exec() {
  _kme_file=${ROOT_DIR:-}/.state/migration-credentials.json
  [ -n "${ROOT_DIR:-}" ] || return 1
  [ -e "$_kme_file" ] || [ -L "$_kme_file" ] || return 1
  _kme_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_kme_node" ] || return 2
  _kme_rc=0
  "$_kme_node" "${LIB_DIR:-$ROOT_DIR/lib}/device-migration.js" "$ROOT_DIR" "$1" "$2" 2>/dev/null || _kme_rc=$?
  case $_kme_rc in 0) return 0 ;; 44) return 1 ;; *) return 2 ;; esac
}
_kc_lookup_status() {
  case $1 in 0) return 0 ;; 44|45) return 1 ;; *) return 2 ;; esac
}

kc_get() {
  _kg_rc=0
  _kc_migration_exec _get "$1" || _kg_rc=$?
  [ "$_kg_rc" -ne 0 ] || return 0
  [ "$_kg_rc" -eq 1 ] || return 2
  command -v security >/dev/null 2>&1 || return 1
  # Preserve credential bytes until validation. security(1) prints one line
  # ending; portable values above have no added delimiter.
  _kg_value=$(security find-generic-password -a "$(_kc_account)" -s "$1" -w 2>/dev/null; _kg_rc=$?; printf x; exit "$_kg_rc") || {
    _kc_lookup_status "$?"; return $?
  }
  _kg_value=${_kg_value%x}
  _kg_nl=$(printf '\nx'); _kg_nl=${_kg_nl%x}
  case $_kg_value in *"$_kg_nl") _kg_value=${_kg_value%"$_kg_nl"}; _kg_cr=$(printf '\r'); _kg_value=${_kg_value%"$_kg_cr"} ;; esac
  printf '%s' "$_kg_value"
}

# Presence checks retain metadata-only Keychain access (no ACL secret prompt).
kc_has() {
  _kh_rc=0
  _kc_migration_exec _has "$1" || _kh_rc=$?
  [ "$_kh_rc" -ne 0 ] || return 0
  [ "$_kh_rc" -eq 1 ] || return 2
  command -v security >/dev/null 2>&1 || return 1
  _kh_rc=0
  security find-generic-password -a "$(_kc_account)" -s "$1" >/dev/null 2>&1 || _kh_rc=$?
  _kc_lookup_status "$_kh_rc"
}

# HTTP credentials are atomic header tokens, not a whitespace-delimited list
# supplied by the account. Reject whitespace/controls before shell transport
# can trim a value or split it into several different candidates.
_valid_http_credential() {
  case $1 in ''|*[[:space:][:cntrl:]]*) return 1 ;; esac
  [ "${#1}" -le 65536 ]
}
read_env_first() {
  for _ref_var in "$@"; do
    [ -n "$_ref_var" ] || continue
    _ref_val=$(printenv "$_ref_var" 2>/dev/null; _ref_rc=$?; printf x; exit "$_ref_rc") || continue
    _ref_val=${_ref_val%x}
    _ref_nl=$(printf '\nx'); _ref_nl=${_ref_nl%x}
    _ref_val=${_ref_val%"$_ref_nl"}
    [ -n "$_ref_val" ] || continue
    _valid_http_credential "$_ref_val" || return 2
    printf '%s' "$_ref_val"
    return 0
  done
  return 1
}
_resolve_keychain_token() {
  _rkc_rc=0
  _rkc_value=$(kc_get "$1"; _rkc_rc=$?; printf x; exit "$_rkc_rc") || _rkc_rc=$?
  case $_rkc_rc in
    0) _rkc_value=${_rkc_value%x}; _valid_http_credential "$_rkc_value" || return 2; printf '%s' "$_rkc_value" ;;
    1) return 0 ;; # absent, optional slot
    *) return 2 ;;
  esac
}
resolve_default_account_token() {
  read_env_first "${DEFAULT_TOKEN_ENV:-}" "${DEFAULT_TOKEN_ENV_FALLBACK:-}" || { [ "$?" -eq 1 ] || return 2; }
}

resolve_explicit_api_token() {
  if read_env_first "${API_KEY_ENV:-}"; then return 0; else [ "$?" -eq 1 ] || return 2; fi
  if [ -n "${API_KEY_REF:-}" ]; then _resolve_keychain_token "$API_KEY_REF"; fi
}

resolve_mode_token() {
  case ${AUTH_MODE:-} in
    keychain)
      [ -z "${AUTH_REFERENCE:-}" ] || _resolve_keychain_token "$AUTH_REFERENCE"
      ;;
    env)
      if read_env_first "${AUTH_REFERENCE:-}"; then return 0; else [ "$?" -eq 1 ] || return 2; fi
      if [ -n "${AUTH_KEYCHAIN_FALLBACK:-}" ]; then _resolve_keychain_token "$AUTH_KEYCHAIN_FALLBACK"; fi
      ;;
    *) return 0 ;;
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
      AUTH_TOKEN=$(resolve_mode_token) || die "provider '$PROVIDER_NAME': credential unavailable or invalid; check Keychain and environment"
      [ -n "$AUTH_TOKEN" ] || die "keychain item '$AUTH_REFERENCE' not found (provider '$PROVIDER_NAME')"
      ;;
    env)
      AUTH_TOKEN=$(resolve_mode_token) || die "provider '$PROVIDER_NAME': credential unavailable or invalid; check Keychain and environment"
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
  _DUAL_DEF_TOKEN=$(resolve_default_account_token) || die "provider '$PROVIDER_NAME': default account credential invalid"
  _DUAL_API_TOKEN=$(resolve_explicit_api_token) || die "provider '$PROVIDER_NAME': API credential unavailable or invalid"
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
  _ds_value=$(resolve_default_account_token) || return 2
  [ -z "$_ds_value" ] || _s=default
  if _surface_available "${API_KEY_ENV:-}" "${API_KEY_REF:-}"; then
    _s="${_s:+$_s+}api"
  else [ "$?" -eq 1 ] || return 2; fi
  printf '%s' "$_s"
}

# Non-destructive availability check used by status/doctor (never prints secrets).
check_auth() {
  if is_dual_source; then
    _ca_state=$(dual_source_state) || return $?
    [ -n "$_ca_state" ]; return $?
  fi
  if [ "${AUTH_MODE:-}" = surfaces ]; then
    _ca_state=$(surface_state) || return $?
    [ -n "$_ca_state" ]; return $?
  fi
  case $AUTH_MODE in
    keychain)
      kc_has "$AUTH_REFERENCE" >/dev/null 2>&1
      ;;
    env)
      _surface_available "$AUTH_REFERENCE" "${AUTH_KEYCHAIN_FALLBACK:-}" ;;
    command)
      _v=$(_eval_auth_command "$AUTH_REFERENCE" 2>/dev/null) && [ -n "$_v" ] ;;
    static|none|native)
      true ;;
    keypool)
      _surface_available "" "${AUTH_KEYS:-} ${PLUS_KEYS:-}" 1 ;;
    *)
      false ;;
  esac
}

check_health() {
  [ -n "${HEALTH_CHECK_URL:-}" ] || return 2
  curl -fsS --max-time 3 "$HEALTH_CHECK_URL" >/dev/null 2>&1
}
