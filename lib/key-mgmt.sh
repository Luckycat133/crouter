#!/bin/sh
# Key management CLI commands (`crouter add`, `crouter remove`, `crouter list keys`).
# Depends on: provider.sh (provider_file, load_provider) and keychain-io.sh.

. "${LIB_DIR:-${ROOT_DIR:-.}/lib}/keychain-io.sh"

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

  _cai_file=$(umask 077 && mktemp "${TMPDIR:-/tmp}/crouter-add.XXXXXX") || die "add: cannot create a temporary file"
  _cai_cleanup() { rm -f "${_cai_file:-}"; }
  trap '_cai_cleanup' EXIT
  trap '_cai_cleanup; exit 130' INT
  trap '_cai_cleanup; exit 143' TERM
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
    _cai_cleanup; trap - EXIT INT TERM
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
      _cai_cleanup; trap - EXIT INT TERM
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
  _cai_cleanup; trap - EXIT INT TERM
  [ -n "$_cai_pick" ] || die "add: '$_cai_choice' is not one of the $_cai_shown listed providers"

  load_provider "$_cai_pick"

  set -- "$_cai_pick"
  if is_surface_provider && [ -n "${PLAN_URL:-}" ] && [ -n "${API_URL:-}" ]; then
    printf 'Which surface? [1] plan (subscription)  [2] api (pay-as-you-go) [1]: '
    IFS= read -r _cai_surface_choice || _cai_surface_choice=
    case $_cai_surface_choice in
      2|api|api-key) set -- "$@" --surface=api ;;
      ''|1|plan|token-plan) set -- "$@" --surface=plan ;;
      q|Q|quit|exit) info "cancelled"; return 0 ;;
      *) die 'add: select plan or api, or cancel' ;;
    esac
  fi
  [ "$_cai_stdin" -eq 0 ] || set -- "$@" --stdin
  cmd_add_key "$@" || return $?

  info ""
  status_one "$_cai_pick"
}

# A single writer resolves names against the current registry, verifies the
# native operation and compensates failures. All argv/env fields are references
# and policy metadata; the new secret travels only on stdin.
_managed_credential_change() {
  [ -n "${NODE_BIN:-}" ] || die 'key management requires Node.js'
  CR_KEY_SOURCE_REVISION="$_key_source_revision" CR_KEY_PROVIDERS_DIR="$PROVIDERS_DIR" CR_KEY_MODE="$AUTH_MODE" CR_DECLARED_PLAN="${_DECLARED_PLAN_KEYS:-}" \
  CR_DECLARED_API="${_DECLARED_API_KEYS:-}" CR_DECLARED_MAIN="${_DECLARED_AUTH_KEYS:-}" \
  CR_DECLARED_PLUS="${_DECLARED_PLUS_KEYS:-}" CR_DECLARED_SINGLE="${_service:-}" \
    "$NODE_BIN" "$LIB_DIR/credential-manager.js" "$ROOT_DIR" "$STATE_DIR" "$_p" "$1" "$2" "$3"
}
_managed_credential_add() {
  if [ "$_secret_stdin" -eq 1 ]; then
    _managed_credential_change "$1" add "$2"
  else
    _secret=$(_prompt_secret "$3") || die 'key input cancelled'
    [ -n "$_secret" ] || die 'add: empty key; aborting'
    printf '%s' "$_secret" | _managed_credential_change "$1" add "$2"
    _managed_rc=$?
    unset _secret
    return "$_managed_rc"
  fi
}

_load_key_provider() {
  [ -n "${NODE_BIN:-}" ] || die 'key management requires Node.js'
  # A user may wait at the prompt while another process imports an updated
  # provider. Bind this operation to the source examined before the prompt.
  _key_source_revision=$("$NODE_BIN" "$LIB_DIR/credential-registry.js" fingerprint "$ROOT_DIR" "$_p" "$PROVIDERS_DIR") || die 'cannot inspect key provider declaration'
  load_provider "$_p"
  _key_current_revision=$("$NODE_BIN" "$LIB_DIR/credential-registry.js" fingerprint "$ROOT_DIR" "$_p" "$PROVIDERS_DIR") || die 'cannot inspect key provider declaration'
  [ "$_key_source_revision" = "$_key_current_revision" ] || die 'credential configuration changed; retry the operation'
}

cmd_add_key() {
  _p=$1; shift
  case ${1:-} in -h|--help) usage_add; return 0 ;; esac
  _load_key_provider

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
    [ -z "$_name" ] || _validate_service_name "$_name"
    _service=
    _managed_credential_add "$_surface" "$_name" "Paste API key for ${_name:-$_p ($_surface)}: "
    return $?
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

  _validate_service_name "$_service"
  _managed_credential_add single "$_service" "Paste API key for $_service ($_p): "
}

cmd_remove_key() {
  case ${1:-} in
    -h|--help) usage_remove; return 0 ;;
    '')        die "remove: name a provider (try: crouter remove <provider> --name <service>)" ;;
  esac
  _p=$1; shift
  case ${1:-} in -h|--help) usage_remove; return 0 ;; esac
  _load_key_provider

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
    _existing=$(_key_var_value "$_var")
    case " $_existing " in *" $_name "*) ;; *) die "remove: service '$_name' is not in $_var" ;; esac
    if [ "$_yes" -eq 0 ]; then
      _confirm_tty "remove $_name from $_surface surface of $_p and delete the Keychain item? [y/N] " || return 0
    fi
    _service=
    _managed_credential_change "$_surface" remove "$_name"
    return $?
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

  _validate_service_name "$_service"
  _managed_credential_change single remove "$_service"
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
  _pkis_state=$_pkis_missing
  if [ -n "$_pkis_service" ]; then
    if kc_has "$_pkis_service" >/dev/null 2>&1; then
      _pkis_state='in Keychain'
    elif [ "$?" -eq 2 ]; then
      _pkis_state='UNAVAILABLE (check Keychain)'
    fi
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
