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
    plan|token-plan) printf 'PLAN_KEYS' ;;
    api|api-key)     printf 'API_KEYS' ;;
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
    ''|.|..|*[!A-Za-z0-9._:@+-]*)
      die "invalid Keychain service name '$1' (use letters, digits, dot, underscore, colon, at, plus, or hyphen)" ;;
  esac
}

# _read_kv <file> <var>   ->  print current value of VAR="..." in file (no quotes, no comments)
_read_kv() {
  awk -v v="$2" '
    $0 ~ "^"v"=" {
      sub("^"v"=\"?", "")
      sub("\"?[[:space:]]*$", "")
      print
      exit
    }
  ' "$1"
}

# Resolve surface metadata and existing/declared key sets for pooled providers.
_resolve_pooled_surface() {
  _rps_provider=$1
  _rps_requested=$2
  _rps_require_endpoint=${3:-0}
  _var=$(_surface_var "$_rps_requested") || return $?
  _surface=$(_canonical_surface "$_rps_requested") || return $?
  if [ "$_rps_require_endpoint" -eq 1 ] && [ "${AUTH_MODE:-}" = surfaces ]; then
    case $_var in
      PLAN_KEYS) [ -n "${PLAN_URL:-}" ] || die "provider '$_rps_provider' has no Token Plan surface" ;;
      API_KEYS)  [ -n "${API_URL:-}" ] || die "provider '$_rps_provider' has no pay-as-you-go API surface" ;;
    esac
  fi
  _existing=$(_key_var_value "$_var")
  _declared=$(_read_kv "$(provider_file "$_rps_provider")" "$_var")
}

_registry_add() {
  _ra_provider=$1 _ra_surface=$2 _ra_service=$3
  _ra_file=$(provider_registry_file "$_ra_provider") || die "STATE_DIR is not configured"
  _ra_dir=$(dirname -- "$_ra_file")
  (umask 077; mkdir -p "$_ra_dir") || die "cannot create key registry directory: $_ra_dir"
  chmod 700 "$_ra_dir" 2>/dev/null || true
  if [ -f "$_ra_file" ] && awk -F '\t' -v s="$_ra_surface" -v n="$_ra_service" \
      '$1 == s && $2 == n {found=1} END {exit !found}' "$_ra_file"; then
    return 0
  fi
  (umask 077; printf '%s\t%s\n' "$_ra_surface" "$_ra_service" >> "$_ra_file") ||
    die "cannot update key registry: $_ra_file"
  chmod 600 "$_ra_file" 2>/dev/null || true
}

_registry_remove() {
  _rr_provider=$1 _rr_surface=$2 _rr_service=$3
  _rr_file=$(provider_registry_file "$_rr_provider") || return 0
  [ -f "$_rr_file" ] || return 0
  if command -v mktemp >/dev/null 2>&1; then
    _rr_tmp=$(umask 077 && mktemp "${_rr_file}.tmp.XXXXXX") ||
      die "cannot create temporary key registry file: $_rr_file"
  else
    _rr_tmp="${_rr_file}.tmp.$$"
    (set -C; umask 077; : > "$_rr_tmp") 2>/dev/null ||
      die "cannot create temporary key registry file: $_rr_file"
  fi
  (umask 077; awk -F '\t' -v s="$_rr_surface" -v n="$_rr_service" \
    '!( $1 == s && $2 == n )' "$_rr_file" > "$_rr_tmp") || {
      rm -f "$_rr_tmp"
      die "cannot update key registry: $_rr_file"
    }
  chmod 600 "$_rr_tmp" 2>/dev/null || true
  mv "$_rr_tmp" "$_rr_file" || {
    rm -f "$_rr_tmp"
    die "cannot replace key registry: $_rr_file"
  }
}

_contains_word() {
  case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac
}

_first_missing_service() {
  for _fms_service in $1; do
    if ! kc_has "$_fms_service" >/dev/null 2>&1; then
      printf '%s' "$_fms_service"
      return 0
    fi
  done
  return 1
}

_single_key_service() {
  if is_dual_source; then
    printf '%s' "${API_KEY_REF:-}"
    return
  fi
  case "${AUTH_MODE:-}" in
    keychain) printf '%s' "${AUTH_REFERENCE:-}" ;;
    env)      printf '%s' "${AUTH_KEYCHAIN_FALLBACK:-${AUTH_REFERENCE:-}}" ;;
    *)        printf '' ;;
  esac
}

_next_key_name() {
  _base=$1
  _existing_names=${2:-}
  _n=2
  while _contains_word "$_existing_names" "${_base}-${_n}" ||
        kc_has "${_base}-${_n}" >/dev/null 2>&1; do
    _n=$((_n + 1))
  done
  printf '%s-%d' "$_base" "$_n"
}

_prompt_secret() {
  [ -r /dev/tty ] || die "no TTY available; cannot prompt for secret"
  _old_stty=$(stty -g 2>/dev/null || true)
  trap 'stty "$_old_stty" 2>/dev/null || true; trap - INT TERM' INT TERM
  printf '%s' "$1" >/dev/tty
  stty -echo 2>/dev/null || true
  IFS= read -r _secret </dev/tty || _secret=
  stty echo 2>/dev/null || true
  printf '\n' >/dev/tty
  trap - INT TERM
  [ -z "$_old_stty" ] || stty "$_old_stty" 2>/dev/null || true
  printf '%s' "$_secret"
  unset _secret
}

_confirm_tty() {
  printf '%s' "$1" >/dev/tty
  _ct_ans=
  IFS= read -r _ct_ans </dev/tty || _ct_ans=
  case $_ct_ans in
    y|Y|yes|YES) return 0 ;;
    *) info "aborted"; return 1 ;;
  esac
}

_read_managed_secret() {
  if [ "$1" -eq 1 ]; then
    IFS= read -r _rms_secret || _rms_secret=
    printf '%s' "$_rms_secret"
  else
    _prompt_secret "$2"
  fi
}

_forget_migrated_key() {
  [ -n "${ROOT_DIR:-}" ] && [ -f "$ROOT_DIR/.state/migration-credentials.json" ] || return 0
  _fmk_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_fmk_node" ] || return 1
  "$_fmk_node" "${LIB_DIR:-$ROOT_DIR/lib}/device-migration.js" "$ROOT_DIR" _forget "$1"
}

# _keychain_put <service> <value>   ->  add or update (-U) a generic password for current account
_keychain_put() {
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
expect eof
catch wait result
exit [lindex $result 3]
EOF
  if [ "$_kcp_rc" -eq 0 ] && [ "${CROUTER_MIGRATING:-0}" != 1 ]; then
    _forget_migrated_key "$1" || return 1
  fi
  return "$_kcp_rc"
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
