#!/bin/sh
# Keychain, TTY secret prompt, surface resolution, and keypool TSV registry I/O.
# Sourced by lib/key-mgmt.sh. Secrets never reach argv or stdout diagnostics.

_keychain_account() {
  printf '%s' "${USER:-${LOGNAME:-$(id -un)}}"
}

# _surface_var <name>   ->  variable name holding the keys for that surface.
# Public surfaces are plan/api. main/plus remain compatibility aliases.
_surface_var() {
  case $1 in
    plan|token-plan)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf PLAN_KEYS; else printf PLUS_KEYS; fi ;;
    api|api-key)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf API_KEYS; else printf AUTH_KEYS; fi ;;
    main)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf 'API_KEYS'; else printf 'AUTH_KEYS'; fi
      ;;
    plus)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf 'PLAN_KEYS'; else printf 'PLUS_KEYS'; fi
      ;;
    *) die "unknown surface '$1' (expected: plan or api)" ;;
  esac
}

_canonical_surface() {
  case $1 in
    plan|token-plan|plus)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf plan; else printf plus; fi ;;
    api|api-key|main)
      if [ "${AUTH_MODE:-}" = surfaces ]; then printf api; else printf main; fi ;;
    *) die "unknown surface '$1' (expected: plan or api)" ;;
  esac
}

_key_var_value() {
  case $1 in
    PLAN_KEYS) printf '%s' "${PLAN_KEYS:-}" ;;
    API_KEYS)  printf '%s' "${API_KEYS:-}" ;;
    AUTH_KEYS) printf '%s' "${AUTH_KEYS:-}" ;;
    PLUS_KEYS) printf '%s' "${PLUS_KEYS:-}" ;;
    *) die "unsupported key variable '$1'" ;;
  esac
}

_validate_service_name() {
  case $1 in
    ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._:@+-]*)
      die 'invalid Keychain service name (start with a letter or digit; use letters, digits, dot, underscore, colon, at, plus, or hyphen)' ;;
  esac
  [ "${#1}" -le 256 ] || die 'invalid Keychain service name (too long)'
}

# Resolve surface metadata and existing/declared key sets for pooled providers.
_resolve_pooled_surface() {
  _rps_provider=$1
  _rps_requested=$2
  _rps_require_endpoint=${3:-0}
  _var=$(_surface_var "$_rps_requested") || return $?
  _surface=$(_canonical_surface "$_rps_requested") || return $?
  if [ "$_rps_require_endpoint" -eq 1 ]; then
    case $_var in
      PLAN_KEYS) [ -n "${PLAN_URL:-}" ] || die "provider '$_rps_provider' has no Token Plan surface" ;;
      API_KEYS)  [ -n "${API_URL:-}" ] || die "provider '$_rps_provider' has no pay-as-you-go API surface" ;;
      PLUS_KEYS) [ -n "${PLUS_URL:-}" ] || die "provider '$_rps_provider' has no legacy plus surface" ;;
    esac
  fi
}

# Low-level metadata helpers retained for internal callers. Normal mutations
# go through credential-manager.js with a single lock and native compensation.
_registry_add() {
  _kr_exec add "$@"
}
_registry_remove() {
  _kr_exec remove "$@"
}
_kr_exec() {
  _kr_action=$1; shift
  _kr_file=$(provider_registry_file "$1") || die 'STATE_DIR is not configured'
  _kr_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_kr_node" ] || die 'key registry requires Node.js'
  "$_kr_node" "${LIB_DIR:-$ROOT_DIR/lib}/credential-registry.js" "$_kr_action" "$_kr_file" "$2" "$3"
}

_single_key_service() {
  if is_dual_source; then
    printf '%s' "${API_KEY_REF:-}"
    return
  fi
  case "${AUTH_MODE:-}" in
    keychain) printf '%s' "${AUTH_REFERENCE:-}" ;;
    env)      printf '%s' "${AUTH_KEYCHAIN_FALLBACK:-}" ;;
    *)        printf '' ;;
  esac
}

_prompt_secret() (
  # The controlling terminal, not a piped stdin, owns any echo change.
  _old_stty=$(stty -g </dev/tty 2>/dev/null) || exit 1
  trap 'stty "$_old_stty" </dev/tty 2>/dev/null || true' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  stty -echo </dev/tty 2>/dev/null || exit 1
  printf '%s' "$1" >/dev/tty
  IFS= read -r _secret </dev/tty || exit 1
  printf '\n' >/dev/tty
  printf '%s' "$_secret"
)

_confirm_tty() {
  printf '%s' "$1" >/dev/tty
  _ct_ans=
  IFS= read -r _ct_ans </dev/tty || _ct_ans=
  case $_ct_ans in
    y|Y|yes|YES) return 0 ;;
    *) info "aborted"; return 1 ;;
  esac
}

_forget_migrated_key() {
  [ -n "${ROOT_DIR:-}" ] && [ -f "$ROOT_DIR/.state/migration-credentials.json" ] || return 0
  _fmk_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_fmk_node" ] || return 1
  "$_fmk_node" "${LIB_DIR:-$ROOT_DIR/lib}/device-migration.js" "$ROOT_DIR" _forget "$1"
}

# _keychain_put <service> <value>   ->  add or update (-U) a generic password for current account
_keychain_put_native() {
  command -v security >/dev/null 2>&1 || {
    echo "security(1) not found; macOS Keychain storage is unavailable on this platform" >&2
    return 127
  }
  command -v expect >/dev/null 2>&1 || {
    echo "expect(1) not found; cannot store secrets without leaking them via argv" >&2
    return 127
  }
  _kcp_rc=0
  CR_KEYCHAIN_ACCOUNT=$(_keychain_account) CR_KEYCHAIN_SERVICE="$1" CR_KEYCHAIN_SECRET="$2" \
    expect -f - >/dev/null 2>&1 <<'EOF' || _kcp_rc=$?
set timeout 10
set account $env(CR_KEYCHAIN_ACCOUNT)
set service $env(CR_KEYCHAIN_SERVICE)
set secret $env(CR_KEYCHAIN_SECRET)
unset env(CR_KEYCHAIN_SECRET)
spawn security add-generic-password -U -a $account -s $service -w
expect {
    -re {password data for new item} { send -- "$secret\r" }
    eof { exit 1 }
    timeout { exit 124 }
}
expect {
    -re {retype} { send -- "$secret\r" }
    eof { exit 1 }
    timeout { exit 124 }
}
expect {
    eof {}
    timeout { exit 124 }
}
catch wait result
exit [lindex $result 3]
EOF
  return "$_kcp_rc"
}

_keychain_put() {
  _keychain_put_native "$1" "$2" || return $?
  if [ "${CROUTER_MIGRATING:-0}" != 1 ]; then _forget_migrated_key "$1" || return 1; fi
}

# _keychain_delete <service>   ->  delete a generic password; missing is okay.
_keychain_delete() {
  if ! command -v security >/dev/null 2>&1; then
    _forget_migrated_key "$1"
    return $?
  fi
  _kd_rc=0
  security delete-generic-password -a "$(_keychain_account)" -s "$1" >/dev/null 2>&1 || _kd_rc=$?
  case $_kd_rc in
    0|44|127) _forget_migrated_key "$1"; return $? ;;
    *) return "$_kd_rc" ;;
  esac
}
