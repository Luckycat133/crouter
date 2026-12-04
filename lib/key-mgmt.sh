#!/bin/sh
# Key management for pooled providers. Built-in service names remain in the
# provider catalog; user-added names live in STATE_DIR/keypools/*.tsv. Secrets
# live only in the macOS Keychain and are never printed.
# Depends on: provider.sh (provider_file, load_provider).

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
  _rr_tmp="$_rr_file.tmp.$$"
  (umask 077; awk -F '\t' -v s="$_rr_surface" -v n="$_rr_service" \
    '!( $1 == s && $2 == n )' "$_rr_file" > "$_rr_tmp") || {
      rm -f "$_rr_tmp"
      die "cannot update key registry: $_rr_file"
    }
  chmod 600 "$_rr_tmp" 2>/dev/null || true
  mv "$_rr_tmp" "$_rr_file"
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

_prompt_secret() {
  [ -r /dev/tty ] || die "no TTY available; cannot prompt for secret"
  _old_stty=$(stty -g 2>/dev/null || true)
  trap 'stty "$_old_stty" 2>/dev/null; trap - INT TERM' INT TERM
  printf '%s' "$1" >/dev/tty
  stty -echo 2>/dev/null
  IFS= read -r _secret </dev/tty || _secret=
  stty echo 2>/dev/null
  printf '\n' >/dev/tty
  trap - INT TERM
  [ -n "$_old_stty" ] && stty "$_old_stty" 2>/dev/null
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

# _keychain_put <service> <value>   ->  add or update (-U) a generic password for current account
_keychain_put() {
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
    -re {password data for new item} { send "$secret\r" }
    eof { exit 1 }
    timeout { exit 124 }
}
expect {
    -re {retype} { send "$secret\r" }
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

_forget_migrated_key() {
  [ -f "${ROOT_DIR:-}/.state/migration-credentials.json" ] || return 0
  "$NODE_BIN" "$LIB_DIR/device-migration.js" "$ROOT_DIR" _forget "$1"
}

# _keychain_delete <service>   ->  delete a generic password; missing is okay.
_keychain_delete() {
  security delete-generic-password -a "$(_keychain_account)" -s "$1" >/dev/null 2>&1
  _kd_rc=$?
  case $_kd_rc in
    0|44|127) _forget_migrated_key "$1"; return $? ;;
    *) return "$_kd_rc" ;;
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

_read_managed_secret() {
  if [ "$1" -eq 1 ]; then
    IFS= read -r _rms_secret || _rms_secret=
    printf '%s' "$_rms_secret"
  else
    _prompt_secret "$2"
  fi
}

cmd_add_interactive() {
  _cai_stdin=0
  _cai_all=0
  for _cai_arg in "$@"; do
    case $_cai_arg in
      --stdin|--from-stdin) _cai_stdin=1 ;;
      --all|-a) _cai_all=1 ;;
      -h|--help)
        usage_add
        return 0 ;;
      *) die "add: unknown argument '$_cai_arg'" ;;
    esac
  done

  _cai_file=$(mktemp "${TMPDIR:-/tmp}/crouter-add.XXXXXX") || die "add: cannot create a temporary file"
  _cai_total=0
  _cai_missing=0
  for _cai_name in $(provider_names); do
    _cai_row=$(
      load_provider "$_cai_name"
      printf '%s\t%s\t%s\t%s' "$_cai_name" "$(provider_status)" "$(provider_auth_mode)" "$MODEL"
    )
    _cai_total=$((_cai_total + 1))
    IFS='	' read -r _cai_rname _cai_st _cai_mode _cai_model <<EOF
$_cai_row
EOF
    [ "$_cai_st" = no-key ] && _cai_missing=$((_cai_missing + 1))
    if [ "$_cai_all" -eq 1 ] || [ "$_cai_st" = no-key ]; then
      printf '%s\t%s\t%s\t%s\n' "$_cai_rname" "$_cai_st" "$_cai_mode" "$_cai_model" >> "$_cai_file"
    fi
  done

  if [ ! -s "$_cai_file" ]; then
    rm -f "$_cai_file"
    info "every one of the $_cai_total providers already has a credential"
    info "note  'crouter add --all' picks any provider, to add or rotate a key"
    return 0
  fi

  if [ "$_cai_all" -eq 1 ]; then
    info "Providers ($_cai_missing of $_cai_total still need a key):"
  else
    info "Providers that still need a key:"
  fi
  _cai_i=0
  while IFS='	' read -r _cai_name _cai_st _cai_mode _cai_model; do
    _cai_i=$((_cai_i + 1))
    printf '  %2d) %-8s %-22s %-11s %s\n' "$_cai_i" "$_cai_st" "$_cai_name" "$_cai_mode" "$_cai_model"
  done < "$_cai_file"
  _cai_shown=$_cai_i

  printf 'Select a provider by number or name (empty cancels): '
  IFS= read -r _cai_choice || _cai_choice=
  case $_cai_choice in
    ''|q|Q|quit|exit)
      rm -f "$_cai_file"
      info "cancelled"
      return 0 ;;
  esac

  _cai_pick=
  case $_cai_choice in
    *[!0-9]*) _cai_pick=$_cai_choice ;;
    *)
      _cai_i=0
      while IFS='	' read -r _cai_name _cai_st _cai_mode _cai_model; do
        _cai_i=$((_cai_i + 1))
        [ "$_cai_i" -eq "$_cai_choice" ] && _cai_pick=$_cai_name
      done < "$_cai_file"
      ;;
  esac
  rm -f "$_cai_file"
  [ -n "$_cai_pick" ] || die "add: '$_cai_choice' is not one of the $_cai_shown listed providers"

  load_provider "$_cai_pick"

  set -- "$_cai_pick"
  if is_surface_provider && [ -n "${PLAN_URL:-}" ] && [ -n "${API_URL:-}" ]; then
    printf 'Which surface? [1] plan (subscription)  [2] api (pay-as-you-go) [1]: '
    IFS= read -r _cai_surface_choice || _cai_surface_choice=
    case $_cai_surface_choice in
      2|api|api-key) set -- "$@" --surface=api ;;
      *) set -- "$@" --surface=plan ;;
    esac
  fi
  [ "$_cai_stdin" -eq 0 ] || set -- "$@" --stdin
  cmd_add_key "$@"

  info ""
  status_one "$_cai_pick"
}

cmd_add_key() {
  _p=$1; shift
  load_provider "$_p"

  if [ "${AUTH_MODE:-}" = "keypool" ] || [ "${AUTH_MODE:-}" = surfaces ]; then
    _surface=$(default_key_surface)
    _name=
    _secret_stdin=0
    while [ $# -gt 0 ]; do
      case $1 in
        --surface) [ $# -ge 2 ] || die "add: --surface needs an argument (plan|api)"
                   _surface=$2; shift 2 ;;
        --surface=*) _surface=${1#--surface=}; shift ;;
        --name)   [ $# -ge 2 ] || die "add: --name needs an argument (keychain service name)"
                  _name=$2; shift 2 ;;
        --name=*) _name=${1#--name=}; shift ;;
        --stdin|--from-stdin) _secret_stdin=1; shift ;;
        -h|--help) info "usage: crouter add <provider> [--surface plan|api] [--name <service>] [--stdin]"; return 0 ;;
        *) die "add: unknown argument '$1'" ;;
      esac
    done

    _resolve_pooled_surface "$_p" "$_surface" 1 || return $?
    _new_registry=0
    if [ -z "$_name" ]; then
      _name=$(_first_missing_service "$_declared" || true)
      if [ -z "$_name" ]; then
        _name=$(_next_key_name "$_p-$_surface" "$_existing")
        _new_registry=1
      fi
    elif ! _contains_word "$_existing" "$_name"; then
      _new_registry=1
    fi
    _validate_service_name "$_name"

    _secret=$(_read_managed_secret "$_secret_stdin" "Paste API key for $_name: ")
    [ -n "$_secret" ] || die "add: empty key; aborting"

    _keychain_put "$_name" "$_secret" || die "add: failed to store '$_name' in macOS Keychain"
    unset _secret

    [ "$_new_registry" -eq 0 ] || _registry_add "$_p" "$_surface" "$_name"

    info "added '$_name' to $_surface surface of provider '$_p'"
    if [ "$_new_registry" -eq 1 ]; then
      info "  registered in $(provider_registry_file "$_p")"
    else
      info "  filled built-in Keychain service ($_var)"
    fi
    info "verify: crouter list $_p"
    return
  fi

  _service=$(_single_key_service)
  if [ -z "$_service" ]; then
    case "${AUTH_MODE:-}" in
      none|static)
        die "provider '$_p' uses ${AUTH_MODE} auth — credentials are supplied by the local proxy, so there is no API key to add" ;;
      command)
        die "provider '$_p' uses command-based auth (AUTH_REFERENCE); crouter add can't manage it" ;;
      *)
        die "provider '$_p' has no Keychain target for add (set AUTH_KEYCHAIN_FALLBACK / AUTH_REFERENCE / API_KEY_REF)" ;;
    esac
  fi
  _secret_stdin=0
  while [ $# -gt 0 ]; do
    case $1 in
      --stdin|--from-stdin) _secret_stdin=1; shift ;;
      -h|--help) info "usage: crouter add <provider> [--stdin]"; return 0 ;;
      *) die "add: '$1' is not valid for a single-key provider" ;;
    esac
  done

  _secret=$(_read_managed_secret "$_secret_stdin" "Paste API key for $_service ($_p): ")
  [ -n "$_secret" ] || die "add: empty key; aborting"
  _keychain_put "$_service" "$_secret" || die "add: failed to store '$_service' in macOS Keychain"
  unset _secret

  info "stored key for '$_p' in Keychain service '$_service'"
  info "verify: crouter list $_p"
}

cmd_remove_key() {
  case ${1:-} in
    -h|--help) usage_remove; return 0 ;;
    '')        die "remove: name a provider (try: crouter remove <provider> --name <service>)" ;;
  esac
  _p=$1; shift
  load_provider "$_p"

  if [ "${AUTH_MODE:-}" = "keypool" ] || [ "${AUTH_MODE:-}" = surfaces ]; then
    _surface=$(default_key_surface)
    _name=
    _yes=0
    while [ $# -gt 0 ]; do
      case $1 in
        --surface) [ $# -ge 2 ] || die "remove: --surface needs an argument (plan|api)"
                   _surface=$2; shift 2 ;;
        --surface=*) _surface=${1#--surface=}; shift ;;
        --name)   [ $# -ge 2 ] || die "remove: --name needs an argument"
                  _name=$2; shift 2 ;;
        --name=*) _name=${1#--name=}; shift ;;
        -y|--yes) _yes=1; shift ;;
        -h|--help) info "usage: crouter remove <provider> --name <service> [--surface plan|api] [-y]"; return 0 ;;
        *) die "remove: unknown argument '$1'" ;;
      esac
    done
    [ -n "$_name" ] || die "remove: --name is required (the keychain service name to remove)"
    _validate_service_name "$_name"

    _resolve_pooled_surface "$_p" "$_surface" 0 || return $?
    _contains_word "$_existing" "$_name" || die "remove: service '$_name' is not in $_var"

    if [ "$_yes" -eq 0 ]; then
      _confirm_tty "remove $_name from $_surface surface of $_p and delete the Keychain item? [y/N] " || return 0
    fi

    _keychain_delete "$_name" || die "remove: failed to delete '$_name' from macOS Keychain"
    if ! _contains_word "$_declared" "$_name"; then
      _registry_remove "$_p" "$_surface" "$_name"
    fi

    info "removed '$_name' from $_surface surface of provider '$_p'"
    return
  fi

  _service=$(_single_key_service)
  [ -n "$_service" ] || die "provider '$_p' has no single-key to remove (mode=${AUTH_MODE:-})"

  _yes=0
  while [ $# -gt 0 ]; do
    case $1 in
      -y|--yes) _yes=1; shift ;;
      -h|--help) info "usage: crouter remove <provider> [-y]"; return 0 ;;
      *) die "remove: unknown argument '$1'" ;;
    esac
  done

  if [ "$_yes" -eq 0 ]; then
    _confirm_tty "delete Keychain item $_service for provider $_p? [y/N] " || return 0
  fi

  _keychain_delete "$_service" || die "remove: failed to delete '$_service' from macOS Keychain"
  info "removed Keychain item '$_service' for provider '$_p'"
}

_print_env_key_status() {
  _peks_label=$1 _peks_var=$2 _peks_fallback=${3:-}
  _peks_val=
  [ -z "$_peks_var" ] || _peks_val=$(printenv "$_peks_var" 2>/dev/null || true)
  if [ -z "$_peks_val" ] && [ -n "$_peks_fallback" ]; then
    _peks_val=$(printenv "$_peks_fallback" 2>/dev/null || true)
  fi
  if [ -n "$_peks_val" ]; then
    printf '  - %s set\n' "$_peks_label"
  else
    printf '  - %s unset\n' "$_peks_label"
  fi
}

_print_kc_item_status() {
  _pkis_label=$1 _pkis_service=$2 _pkis_missing=$3 _pkis_padded=${4:-0}
  if [ -n "$_pkis_service" ] && kc_has "$_pkis_service" >/dev/null 2>&1; then
    _pkis_state='in Keychain'
  else
    _pkis_state=$_pkis_missing
  fi
  if [ "$_pkis_padded" -eq 1 ]; then
    printf '  - %-40s %s\n' "$_pkis_label" "$_pkis_state"
  else
    printf '  - %s %s\n' "$_pkis_label" "$_pkis_state"
  fi
}

cmd_list_keys() {
  case ${1:-} in
    -h|--help) usage_list_keys; return 0 ;;
  esac
  if [ -z "${1:-}" ]; then
    for _n in $(provider_names); do
      cmd_list_keys_one "$_n"
      echo
    done
    return
  fi
  cmd_list_keys_one "$1"
}

cmd_list_keys_one() {
  _p=$1
  load_provider "$_p"

  _ds=''; is_dual_source && _ds=' (dual-source)'
  printf 'provider: %s   auth_mode: %s%s\n' "$_p" "${AUTH_MODE:-}" "$_ds"

  if is_dual_source; then
    [ -z "${DEFAULT_TOKEN_ENV:-}" ] ||
      _print_env_key_status "default account: env:$DEFAULT_TOKEN_ENV" "$DEFAULT_TOKEN_ENV" "${DEFAULT_TOKEN_ENV_FALLBACK:-}"
    [ -z "${API_KEY_ENV:-}" ] ||
      _print_env_key_status "api key: env:$API_KEY_ENV" "$API_KEY_ENV"
    [ -z "${API_KEY_REF:-}" ] ||
      _print_kc_item_status "api key: keychain:$API_KEY_REF" "$API_KEY_REF" "MISSING" 0
    return
  fi

  case "${AUTH_MODE:-}" in
    keypool|surfaces)
      if [ "${AUTH_MODE:-}" = surfaces ]; then _surfaces="plan api"; else _surfaces="main plus"; fi
      for _surface in $_surfaces; do
        _var=$(_surface_var "$_surface")
        _existing=$(_key_var_value "$_var")
        [ -z "$_existing" ] && continue
        printf '%-8s surface (%s):\n' "$_surface" "$_var"
        for _w in $_existing; do
          _print_kc_item_status "$_w" "$_w" "MISSING from Keychain" 1
        done
      done
      if [ "${AUTH_MODE:-}" = surfaces ]; then
        [ -z "${PLAN_KEY_ENV:-}" ] || _print_env_key_status "plan env:$PLAN_KEY_ENV" "$PLAN_KEY_ENV"
        [ -z "${API_KEY_ENV:-}" ] || _print_env_key_status "api env:$API_KEY_ENV" "$API_KEY_ENV"
      fi
      ;;
    keychain)
      _ref=${AUTH_REFERENCE:-}
      _print_kc_item_status "${_ref:-<AUTH_REFERENCE unset>}" "$_ref" "MISSING" 1
      ;;
    env)
      _print_env_key_status "env:${AUTH_REFERENCE:-}" "${AUTH_REFERENCE:-}"
      [ -z "${AUTH_KEYCHAIN_FALLBACK:-}" ] ||
        _print_kc_item_status "keychain:$AUTH_KEYCHAIN_FALLBACK" "$AUTH_KEYCHAIN_FALLBACK" "MISSING" 0
      ;;
    static)
      printf '  - static placeholder: %s\n' "${AUTH_REFERENCE:-<none>}"
      ;;
    none)
      printf '  - (no key — local proxy supplies auth)\n'
      ;;
    native)
      printf '  - (native cloud credential chain; no crouter key)\n'
      ;;
    *)
      printf '  - (unsupported AUTH_MODE: %s)\n' "${AUTH_MODE:-}"
      ;;
  esac
  return 0
}
