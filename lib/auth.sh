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
_collect_token_pool() {
  _ctp_env_name=$1
  _ctp_refs=$2
  _ctp_require_kc=${3:-0}
  _POOL_TOKENS=""
  _POOL_FIRST_TOKEN=""
  _POOL_COUNT=0

  if [ -n "$_ctp_env_name" ]; then
    _ctp_val=$(printenv "$_ctp_env_name" 2>/dev/null || true)
    if [ -n "$_ctp_val" ]; then
      _POOL_TOKENS=$_ctp_val
      _POOL_FIRST_TOKEN=$_ctp_val
      _POOL_COUNT=1
    fi
  fi
  for _ctp_ref in $_ctp_refs; do
    _ctp_val=$(kc_get "$_ctp_ref" || true)
    if [ -z "$_ctp_val" ]; then
      [ "$_ctp_require_kc" -eq 0 ] || die "keychain item '$_ctp_ref' not found (provider '$PROVIDER_NAME')"
      continue
    fi
    [ -n "$_POOL_FIRST_TOKEN" ] || _POOL_FIRST_TOKEN=$_ctp_val
    _POOL_TOKENS="${_POOL_TOKENS:+$_POOL_TOKENS }$_ctp_val"
    _POOL_COUNT=$((_POOL_COUNT + 1))
  done
}

# ---------------------------------------------------------------------------
# Token Plan + pay-as-you-go surfaces. Unlike the legacy keypool contract,
# credentials are resolved into two distinct pools and converted directly to
# explicit candidates. There is deliberately no keys x URLs cross product.
# ---------------------------------------------------------------------------
resolve_surface_tokens() {
  _allow_missing=${1:-0}
  _collect_token_pool "${PLAN_KEY_ENV:-}" "${PLAN_KEYS:-}" 0
  _PLAN_TOKENS=$_POOL_TOKENS
  _PLAN_FIRST_TOKEN=$_POOL_FIRST_TOKEN
  _SURFACE_COUNT=$_POOL_COUNT

  _collect_token_pool "${API_KEY_ENV:-}" "${API_KEYS:-}" 0
  _API_TOKENS=$_POOL_TOKENS
  _API_FIRST_TOKEN=$_POOL_FIRST_TOKEN
  _SURFACE_COUNT=$((_SURFACE_COUNT + _POOL_COUNT))

  if [ "$_allow_missing" -eq 0 ] && [ "$_SURFACE_COUNT" -eq 0 ]; then
    die "provider '$PROVIDER_NAME': no Token Plan or API key configured (use crouter add '$PROVIDER_NAME' --surface plan|api)"
  fi
}

build_surface_candidates() {
  CR_MODEL="${MODEL:-}" CR_MODEL_OPUS="${MODEL_OPUS:-}" CR_MODEL_SONNET="${MODEL_SONNET:-}" \
  CR_MODEL_HAIKU="${MODEL_HAIKU:-}" CR_MODEL_SUBAGENT="${MODEL_SUBAGENT:-}" \
  CR_PLAN_URL="${PLAN_URL:-}" CR_PLAN_TYPE="${PLAN_AUTH_TYPE:-bearer}" \
  CR_PLAN_TOKENS="${_PLAN_TOKENS:-}" CR_PLAN_MODEL="${PLAN_MODEL:-}" \
  CR_PLAN_MODEL_OPUS="${PLAN_MODEL_OPUS:-}" CR_PLAN_MODEL_SONNET="${PLAN_MODEL_SONNET:-}" \
  CR_PLAN_MODEL_HAIKU="${PLAN_MODEL_HAIKU:-}" CR_PLAN_MODEL_SUBAGENT="${PLAN_MODEL_SUBAGENT:-}" \
  CR_API_URL="${API_URL:-}" CR_API_TYPE="${API_AUTH_TYPE:-bearer}" \
  CR_API_TOKENS="${_API_TOKENS:-}" CR_API_MODEL="${API_MODEL:-}" \
  CR_API_MODEL_OPUS="${API_MODEL_OPUS:-}" CR_API_MODEL_SONNET="${API_MODEL_SONNET:-}" \
  CR_API_MODEL_HAIKU="${API_MODEL_HAIKU:-}" CR_API_MODEL_SUBAGENT="${API_MODEL_SUBAGENT:-}" \
    "$NODE_BIN" "$LIB_DIR/route-build.js" surface-candidates
}

# Publish session-owned proxy state only after the child reports its loopback port.
# Each caller builds its own endpoint/credential bindings and chooses whether
# failure aborts the launch or falls back to a direct connection.
_launch_keypool_proxy() {
  KEYPOOL_AUTH_TOKEN=$(_new_local_proxy_token) || die "failed to generate a local keypool token"
  _pool_output=$(umask 077 && mktemp "${TMPDIR:-/tmp}/crouter-keypool.XXXXXX") || return 1
  KEYPOOL_PID=""
  _kp_startup_cleanup() {
    rm -f "${_pool_output:-}"
    if [ -n "${KEYPOOL_PID:-}" ]; then
      kill "$KEYPOOL_PID" 2>/dev/null || true
      wait "$KEYPOOL_PID" 2>/dev/null || true
      KEYPOOL_PID=""
    fi
  }
  trap '_kp_startup_cleanup; exit 130' INT
  trap '_kp_startup_cleanup; exit 143' TERM
  KEYPOOL_CANDIDATES="$1" KEYPOOL_PORT=0 KEYPOOL_CLIENT_TOKEN="$KEYPOOL_AUTH_TOKEN" \
    CROUTER_CANDIDATE_COOLDOWN_MS="${CROUTER_CANDIDATE_COOLDOWN_MS:-300000}" \
    "$NODE_BIN" "$BIN_DIR/keypool-proxy" > "$_pool_output" 2>/dev/null &
  KEYPOOL_PID=$!

  _pool_port=""
  _pool_offset=0
  _pool_attempt=0
  _pool_nl_sentinel=$(printf '\nx')
  while [ "$_pool_attempt" -lt 30 ]; do
    if [ -r "$_pool_output" ]; then
      _pool_size=$(LC_ALL=C wc -c < "$_pool_output" 2>/dev/null || printf '0')
      _pool_size=$(printf '%s' "$_pool_size" | tr -d '[:space:]')
      if [ -n "$_pool_size" ] && [ "$_pool_size" -gt "$_pool_offset" ]; then
        _pool_delta=$(LC_ALL=C awk -v off="$_pool_offset" -v fsize="$_pool_size" '
          BEGIN {
            file = ARGV[1]
            start_off = off + 0
            limit = fsize + 0
            pos = 0
            complete_end = start_off
            port = ""
            while ((getline line < file) > 0) {
              line_start = pos
              line_end = pos + length(line) + 1
              pos = line_end
              if (line_end <= limit) {
                if (line_end > complete_end) {
                  complete_end = line_end
                }
                if (line_start >= start_off && index(line, "KEYPOOL_LISTENING_PORT=") == 1) {
                  port = substr(line, 24)
                }
              }
            }
            close(file)
            if (complete_end > start_off) {
              printf "%d\t%s\n", complete_end, port
            }
            exit 0
          }
        ' "$_pool_output" 2>/dev/null || true)
        if [ -n "$_pool_delta" ]; then
          _pool_next_off=${_pool_delta%%	*}
          _pool_cand_port=${_pool_delta#*	}
          if [ "$_pool_next_off" -gt "$_pool_offset" ]; then
            _pool_last_byte=$(LC_ALL=C dd if="$_pool_output" bs=1 skip="$((_pool_next_off - 1))" count=1 2>/dev/null || true; printf 'x')
            if [ "$_pool_last_byte" = "$_pool_nl_sentinel" ]; then
              _pool_offset=$_pool_next_off
              case $_pool_cand_port in
                ''|*[!0-9]*) ;;
                *) _pool_port=$_pool_cand_port ;;
              esac
            fi
          fi
        fi
      fi
    fi
    [ -n "$_pool_port" ] && break
    kill -0 "$KEYPOOL_PID" 2>/dev/null || break
    sleep 0.1
    _pool_attempt=$((_pool_attempt + 1))
  done
  rm -f "$_pool_output"
  _kp_restore_traps() {
    if command -v _crouter_prelaunch_cleanup >/dev/null 2>&1; then
      trap '_crouter_prelaunch_cleanup; exit 130' INT
      trap '_crouter_prelaunch_cleanup; exit 143' TERM
    else
      trap - INT TERM
    fi
  }
  if [ -z "$_pool_port" ]; then
    kill "$KEYPOOL_PID" 2>/dev/null || true
    wait "$KEYPOOL_PID" 2>/dev/null || true
    KEYPOOL_PID=""
    _kp_restore_traps
    return 1
  fi
  _kp_restore_traps
  KEYPOOL_URL="http://127.0.0.1:$_pool_port"
  export KEYPOOL_URL KEYPOOL_PID
}

start_surface_pool() {
  [ -n "$NODE_BIN" ] || die "node not found; surface keypool cannot start"
  resolve_surface_tokens
  _cands=$(build_surface_candidates)
  [ "$_cands" != "[]" ] || die "provider '$PROVIDER_NAME': no usable surface candidates"

  _launch_keypool_proxy "$_cands" || die "surface keypool failed to start (provider '$PROVIDER_NAME')"
  info "auth: Token Plan/API candidates isolated ($_SURFACE_COUNT credential(s), local failover on $KEYPOOL_URL)"
}

_surface_available() {
  _env_name=$1
  _refs=$2
  if read_env_first "$_env_name" >/dev/null; then
    return 0
  fi
  for _ref in $_refs; do
    if kc_has "$_ref" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

surface_state() {
  _state=""
  if _surface_available "${PLAN_KEY_ENV:-}" "${PLAN_KEYS:-}"; then
    _state=plan
  fi
  if _surface_available "${API_KEY_ENV:-}" "${API_KEYS:-}"; then
    _state="${_state:+$_state+}api"
  fi
  printf '%s' "$_state"
}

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

# Plus-endpoint ordering: PLUS keys stay bound to PLUS_URL and are tried before
# the main keys bound to BASE_URL. They are never cross-combined.
resolve_keypool_tokens() {
  _rkt_require=$((1 - ${1:-0}))
  _plus_pool=""
  _KEYPOOL_PLUS_COUNT=0
  if [ -n "${PLUS_URL:-}" ] && [ -n "${PLUS_KEYS:-}" ]; then
    _collect_token_pool "" "$PLUS_KEYS" "$_rkt_require"
    _plus_pool=$_POOL_TOKENS
    _KEYPOOL_PLUS_COUNT=$_POOL_COUNT
  fi
  _collect_token_pool "" "${AUTH_KEYS:-}" "$_rkt_require"
  _main_pool=$_POOL_TOKENS
  _KEYPOOL_COUNT=$((_KEYPOOL_PLUS_COUNT + _POOL_COUNT))
}

build_legacy_keypool_candidates() {
  CR_PLAN_URL="${PLUS_URL:-}" CR_PLAN_TYPE="${_AUTH_SCHEME:-both}" \
  CR_PLAN_TOKENS="${_plus_pool:-}" \
  CR_API_URL="$BASE_URL" CR_API_TYPE="${_AUTH_SCHEME:-both}" \
  CR_API_TOKENS="${_main_pool:-}" \
    "$NODE_BIN" "$LIB_DIR/route-build.js" surface-candidates
}

start_keypool() {
  [ -n "$NODE_BIN" ] || die "node not found; keypool proxy cannot start"
  [ -n "${AUTH_KEYS:-}" ] || die "provider '$PROVIDER_NAME': AUTH_MODE=keypool requires AUTH_KEYS"

  resolve_keypool_tokens 0
  _cands=$(build_legacy_keypool_candidates)

  _launch_keypool_proxy "$_cands" || die "keypool proxy failed to start (provider '$PROVIDER_NAME')"
  _ntargets=1
  [ -n "$_plus_pool" ] && _ntargets=2
  if [ "$_ntargets" -gt 1 ]; then
    _note=" (plus-first: $_ntargets bound endpoints, $_KEYPOOL_COUNT keys)"
  else
    _note=" ($_KEYPOOL_COUNT keys, 1 endpoint)"
  fi
  info "keypool: proxy on $KEYPOOL_URL$_note"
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
