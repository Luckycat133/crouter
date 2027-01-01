#!/bin/sh
# Key-pool and credential-pool helpers extracted from lib/auth.sh.

# Shared pool collector for optional env credential + Keychain reference list.
_collect_token_pool() {
  _ctp_env_name=$1
  _ctp_refs=$2
  _ctp_require_kc=${3:-0}
  _POOL_TOKENS=""
  _POOL_FIRST_TOKEN=""
  _POOL_COUNT=0

  if [ -n "$_ctp_env_name" ]; then
    _ctp_rc=0
    _ctp_val=$(read_env_first "$_ctp_env_name") || _ctp_rc=$?
    [ "$_ctp_rc" -ne 2 ] || die "provider '$PROVIDER_NAME': invalid credential in environment reference '$_ctp_env_name'"
    if [ -n "$_ctp_val" ]; then
      _POOL_TOKENS=$_ctp_val
      _POOL_FIRST_TOKEN=$_ctp_val
      _POOL_COUNT=1
    fi
  fi
  for _ctp_ref in $_ctp_refs; do
    _ctp_val=$(_resolve_keychain_token "$_ctp_ref") || die "provider '$PROVIDER_NAME': credential '$_ctp_ref' unavailable or invalid; check Keychain"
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
  _PLAN_TOKENS= _PLAN_FIRST_TOKEN= _API_TOKENS= _API_FIRST_TOKEN= _SURFACE_COUNT=0
  # A credential reference by itself does not declare a billing surface.
  # Never fetch a token for a missing endpoint or expose it to session assets.
  if [ -n "${PLAN_URL:-}" ]; then
    _collect_token_pool "${PLAN_KEY_ENV:-}" "${PLAN_KEYS:-}" 0
    _PLAN_TOKENS=$_POOL_TOKENS
    _PLAN_FIRST_TOKEN=$_POOL_FIRST_TOKEN
    _SURFACE_COUNT=$_POOL_COUNT
  fi
  if [ -n "${API_URL:-}" ]; then
    _collect_token_pool "${API_KEY_ENV:-}" "${API_KEYS:-}" 0
    _API_TOKENS=$_POOL_TOKENS
    _API_FIRST_TOKEN=$_POOL_FIRST_TOKEN
    _SURFACE_COUNT=$((_SURFACE_COUNT+_POOL_COUNT))
  fi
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
    trap '' INT TERM HUP
    rm -f "${_pool_output:-}"
    if [ -n "${KEYPOOL_PID:-}" ]; then
      kill "$KEYPOOL_PID" 2>/dev/null || true
      wait "$KEYPOOL_PID" 2>/dev/null || true
      KEYPOOL_PID=""
    fi
  }
  trap '_kp_startup_cleanup; exit 130' INT
  trap '_kp_startup_cleanup; exit 143' TERM
  trap '_kp_startup_cleanup; exit 129' HUP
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
      trap '_crouter_prelaunch_cleanup; exit 129' HUP
    else
      trap - INT TERM HUP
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
  _cands=$(build_surface_candidates) || die "provider '$PROVIDER_NAME': cannot construct valid credential candidates"
  [ "$_cands" != "[]" ] || die "provider '$PROVIDER_NAME': no usable surface candidates"

  _launch_keypool_proxy "$_cands" || die "surface keypool failed to start (provider '$PROVIDER_NAME')"
  info "auth: Token Plan/API candidates isolated ($_SURFACE_COUNT credential(s), local failover on $KEYPOOL_URL)"
}

_surface_available() {
  _env_name=$1
  _refs=$2
  _sa_strict=${3:-0} _sa_rc=1
  if read_env_first "$_env_name" >/dev/null; then
    [ "$_sa_strict" -eq 1 ] || return 0
    _sa_rc=0
  else [ "$?" -eq 1 ] || return 2; fi
  for _ref in $_refs; do
    if kc_has "$_ref" >/dev/null 2>&1; then
      [ "$_sa_strict" -eq 1 ] || return 0
      _sa_rc=0
    else [ "$?" -eq 1 ] || return 2; fi
  done
  return "$_sa_rc"
}

surface_state() {
  _state=""
  if [ -n "${PLAN_URL:-}" ]; then
    if _surface_available "${PLAN_KEY_ENV:-}" "${PLAN_KEYS:-}" 1; then _state=plan
    else [ "$?" -eq 1 ] || return 2; fi
  fi
  if [ -n "${API_URL:-}" ]; then
    if _surface_available "${API_KEY_ENV:-}" "${API_KEYS:-}" 1; then _state="${_state:+$_state+}api"
    else [ "$?" -eq 1 ] || return 2; fi
  fi
  printf '%s' "$_state"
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
  _cands=$(build_legacy_keypool_candidates) || die "provider '$PROVIDER_NAME': cannot construct valid credential candidates"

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
