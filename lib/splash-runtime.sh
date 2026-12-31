#!/bin/sh
_splash_validate_port() {
  case $1 in ''|0*|*[!0-9]*|??????*) die 'Splash ports must be integers from 1 to 65535' ;; esac
  [ "$1" -gt 0 ] && [ "$1" -le 65535 ] || die 'Splash ports must be integers from 1 to 65535'
}
splash_port_plan() {
  _splash_inkling_port=${SPLASH_INKLING_PORT:-11570}
  _splash_qwen36_port=${SPLASH_QWEN36_PORT:-11571}
  _splash_qwen38_port=${SPLASH_QWEN38_PORT:-11572}
  _splash_qwen38_huihui_port=${SPLASH_QWEN38_HUIHUI_PORT:-11573}
  _splash_inkling_unbound_port=${SPLASH_INKLING_UNBOUND_PORT:-11574}
  _splash_qwen4_port=${SPLASH_QWEN4_PORT:-11577}
  _splash_seen_ports=" "
  for _splash_port in "$_splash_inkling_port" "$_splash_qwen36_port" "$_splash_qwen38_port" "$_splash_qwen38_huihui_port" "$_splash_inkling_unbound_port" "$_splash_qwen4_port"; do
    _splash_validate_port "$_splash_port"
    case $_splash_seen_ports in *" $_splash_port "*) die 'Splash model ports must be distinct' ;; esac
    _splash_seen_ports="$_splash_seen_ports$_splash_port "
  done
}
splash_model_plan() {
  _splash_mmproj=
  case $1 in
    inkling-2-mini)
      _splash_kind=inkling
      _splash_context_cap=1010000
      _splash_port=${_splash_inkling_port:-11570}
      _splash_target=${SPLASH_INKLING_MODEL_DIR:-$HOME/.local/share/splash/models/Inkling-2-Mini}
      _splash_draft=${SPLASH_INKLING_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Inkling-2-Mini-DFlash2}
      ;;
    hauhau/qwen3.6-35b-a3b)
      _splash_kind=qwen36
      _splash_context_cap=262144
      _splash_port=${_splash_qwen36_port:-11571}
      _splash_target=${SPLASH_QWEN36_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX}
      _splash_draft=${SPLASH_QWEN36_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.6-35B-A3B-DFlash2}
      ;;
    splash/qwen3.8-27b)
      _splash_kind=qwen38
      _splash_context_cap=262144
      _splash_port=${_splash_qwen38_port:-11572}
      _splash_target=${SPLASH_QWEN38_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.8-27B-EigenLabs-4bit-mtp}
      _splash_draft=${SPLASH_QWEN38_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.8-27B-DFlash2}
      ;;
    splash-huihui/qwen3.8-27b)
      _splash_kind=qwen38-huihui
      _splash_context_cap=262144
      _splash_port=${_splash_qwen38_huihui_port:-11573}
      _splash_target=${SPLASH_QWEN38_HUIHUI_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.8-27B-Huihui-Abliterated-MLX-4bit/4bit}
      _splash_draft=${SPLASH_QWEN38_HUIHUI_DRAFT_DIR:-${SPLASH_QWEN38_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.8-27B-DFlash2}}
      ;;
    inkling-2-mini-unbound-v3)
      _splash_kind=inkling-unbound
      _splash_context_cap=1010000
      _splash_port=${_splash_inkling_unbound_port:-11574}
      _splash_target=${SPLASH_INKLING_UNBOUND_MODEL_FILE:-$HOME/.local/share/splash/models/Inkling-2-Mini-Unbound-v3-GGUF/Inkling-2-Mini-Unbound-v3-Q4_K_M.gguf}
      _splash_draft=${SPLASH_INKLING_UNBOUND_DRAFT_DIR:-${SPLASH_INKLING_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Inkling-2-Mini-DFlash2}}
      _splash_mmproj=${SPLASH_INKLING_UNBOUND_MMPROJ_FILE:-$HOME/.local/share/splash/models/Inkling-2-Mini-Unbound-v3-GGUF/mmproj-Inkling-2-Mini-Q8_0.gguf}
      ;;
    splash/qwen4-35b-a3b)
      _splash_kind=qwen4
      _splash_context_cap=1048576
      _splash_port=${_splash_qwen4_port:-11577}
      _splash_target=${SPLASH_QWEN4_MODEL_FILE:-${SPLASH_QWEN4_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen4-35B-A3B-MLX-4bit}}
      _splash_draft=${SPLASH_QWEN4_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen4-35B-A3B-Dflash2}
      _splash_mmproj=${SPLASH_QWEN4_MMPROJ_FILE:-}
      ;;
    *) die 'Splash supports inkling, inkling-unbound, qwen3.6-hauhau, qwen3.8, qwen3.8-huihui or qwen4; select one with --model' ;;
  esac
  _splash_model=$1
  EXTRA_ENV="$EXTRA_ENV
ANTHROPIC_SMALL_FAST_MODEL=$1"
  _splash_state=${SPLASH_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/splash}
  _splash_binary=${SPLASH_BIN:-splash}
  _splash_wait=${SPLASH_STARTUP_TIMEOUT_SECONDS:-900}
  MODEL_SERVICE=splash-$_splash_kind
  BASE_URL=http://127.0.0.1:$_splash_port
  HEALTH_CHECK_URL=$BASE_URL/ready
}
splash_start_sync() {
  # A composed provider can supply a smaller acquisition ceiling without
  # mutating crouter's sealed, readonly client LaunchPlan.
  _splash_sync_cap=${1:-$CONTEXT_TOKENS}
  _SPLASH_SYNC_DIR= _SPLASH_ACQUIRE_PID= _SPLASH_ACQUIRE_STAMP= _SPLASH_LEASE= _SPLASH_SYNC_READY=0
  _SPLASH_SYNC_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-splash-sync.XXXXXX") || die 'Could not create Splash lease session'
  chmod 700 "$_SPLASH_SYNC_DIR"
  # A known exact claim survives cancellation or an incomplete result.
  _SPLASH_LEASE=$("$NODE_BIN" -e '
    const fs=require("fs"),crypto=require("crypto"),path=require("path");
    const token=crypto.randomUUID();
    fs.writeFileSync(path.join(process.argv[1],"lease.json"),JSON.stringify({token}),{mode:0o600,flag:"wx"});
    process.stdout.write(token);
  ' "$_SPLASH_SYNC_DIR") || die 'Could not allocate Splash lease claim'
  # Songe can invoke this hook inside a parent-registered local worker;
  # use its actual shell PID rather than a command-substitution PPID.
  _splash_owner=${_local_self:-$$}
  set -- "$_splash_kind" "$_splash_state" "$_splash_model" "$_splash_target" "$_splash_draft" "$_splash_port" "$_splash_sync_cap" "$_splash_owner" "$_splash_binary" "$_splash_wait"
  if [ -n "$_splash_mmproj" ]; then set -- "$@" "$_splash_mmproj"; fi
  "$NODE_BIN" "$LIB_DIR/splash-runtime.js" acquire "$@" --lease-token "$_SPLASH_LEASE" --cancel-file "$_SPLASH_SYNC_DIR/cancelled" \
    </dev/null >"$_SPLASH_SYNC_DIR/result.json" 2>"$_SPLASH_SYNC_DIR/error.log" &
  _SPLASH_ACQUIRE_PID=$!
  _SPLASH_ACQUIRE_STAMP=$(LC_ALL=C ps -p "$_SPLASH_ACQUIRE_PID" -o lstart= 2>/dev/null) || _SPLASH_ACQUIRE_STAMP=
  _splash_acquire_rc=0
  wait "$_SPLASH_ACQUIRE_PID" || _splash_acquire_rc=$?
  _SPLASH_ACQUIRE_PID= _SPLASH_ACQUIRE_STAMP=
  [ "$_splash_acquire_rc" -eq 0 ] || die "Splash could not start the selected local model; inspect $_SPLASH_SYNC_DIR/error.log"
  RUNTIME_CONTEXT_TOKENS=$("$NODE_BIN" -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    if(r.lease!==process.argv[2]||r.model!==process.argv[3]||r.url!=="http://127.0.0.1:"+process.argv[4]||
      !Number.isSafeInteger(r.context)||r.context<1||r.context>Number(process.argv[5]))process.exit(1);
    process.stdout.write(String(r.context));
  ' "$_SPLASH_SYNC_DIR/result.json" "$_SPLASH_LEASE" "$_splash_model" "$_splash_port" "$_splash_sync_cap") || die "Invalid Splash lease result; inspect $_SPLASH_SYNC_DIR/error.log"
  _SPLASH_SYNC_READY=1
  _local_adapter_url=$BASE_URL
}
splash_start() {
  _SPLASH_SESSION_DIR=
  _SPLASH_SESSION_PID=
  _SPLASH_LEASE= _SPLASH_SYNC_DIR= _SPLASH_ACQUIRE_PID= _SPLASH_ACQUIRE_STAMP= _SPLASH_SYNC_READY=0
  if [ "${_SPLASH_DEFER_START:-0}" != 1 ]; then splash_start_sync; return; fi
  _SPLASH_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-splash-session.XXXXXX") || die 'Could not create Splash session'
  chmod 700 "$_SPLASH_SESSION_DIR"
  set -- "$_splash_kind" "$_splash_state" "$_splash_model" "$_splash_target" "$_splash_draft" "$_splash_port" "$CONTEXT_TOKENS" "$$" "$_splash_binary" "$_splash_wait"
  if [ -n "$_splash_mmproj" ]; then set -- "$@" "$_splash_mmproj"; fi
  "$NODE_BIN" "$LIB_DIR/splash-session.js" serve "$_SPLASH_SESSION_DIR" "$@" \
    </dev/null >"$_SPLASH_SESSION_DIR/server.log" 2>&1 &
  _SPLASH_SESSION_PID=$!
  "$NODE_BIN" "$LIB_DIR/splash-session.js" register "$_SPLASH_SESSION_DIR" gate "$_SPLASH_SESSION_PID" "$$" || die "Splash waiting endpoint exited before registration; inspect $_SPLASH_SESSION_DIR/server.log"
  _splash_checks=0
  while [ ! -s "$_SPLASH_SESSION_DIR/frontend.json" ]; do
    if ! kill -0 "$_SPLASH_SESSION_PID" 2>/dev/null; then
      info "Splash session failed; details: $_SPLASH_SESSION_DIR/server.log"
      die 'Splash waiting endpoint could not start'
    fi
    _splash_checks=$((_splash_checks + 1))
    [ "$_splash_checks" -lt 200 ] || die 'Splash waiting endpoint startup timed out'
    sleep 0.05
  done
  _local_adapter_url=$("$NODE_BIN" -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    if(!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(r.url))process.exit(1);
    process.stdout.write(r.url);
  ' "$_SPLASH_SESSION_DIR/frontend.json") || die 'Invalid Splash session endpoint'
  RUNTIME_CONTEXT_TOKENS=$("$NODE_BIN" -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    if(!Number.isSafeInteger(r.context)||r.context<1)process.exit(1);
    process.stdout.write(String(r.context));
  ' "$_SPLASH_SESSION_DIR/frontend.json") || die 'Invalid Splash session context'
  info 'Splash: opening Claude; requests wait here until the local model is ready.'
}
splash_stop() {
  if [ -n "${_SPLASH_SESSION_DIR:-}" ]; then
    (umask 077; set -C; : >"$_SPLASH_SESSION_DIR/cancelled") 2>/dev/null || [ -e "$_SPLASH_SESSION_DIR/cancelled" ] || return 1
    # Stop verifies this session process. Keep diagnostics if ownership or
    # shutdown cannot be proved; never delete a live session directory.
    if [ ! -s "$_SPLASH_SESSION_DIR/owner.json" ] && [ ! -s "$_SPLASH_SESSION_DIR/gate.json" ]; then
      return 0
    fi
    "$NODE_BIN" "$LIB_DIR/splash-session.js" stop "$_SPLASH_SESSION_DIR" || return 1
    if [ -n "${_SPLASH_SESSION_PID:-}" ]; then wait "$_SPLASH_SESSION_PID" 2>/dev/null || true; fi
    # A gate killed before its own cleanup may have committed a native
    # lease. Its private preallocated claim authorizes an idempotent release
    # only after the parent has verified the gate is gone.
    "$NODE_BIN" "$LIB_DIR/splash-session.js" release-claim "$_SPLASH_SESSION_DIR" "$_splash_kind" "$_splash_state" || return 1
    if [ -s "$_SPLASH_SESSION_DIR/frontend.json" ] && [ ! -e "$_SPLASH_SESSION_DIR/startup-failed" ] && [ ! -e "$_SPLASH_SESSION_DIR/cleanup-failed" ]; then
      rm -rf "$_SPLASH_SESSION_DIR"
    fi
    _SPLASH_SESSION_DIR= _SPLASH_SESSION_PID=
  fi
  if [ -n "${_SPLASH_ACQUIRE_PID:-}" ]; then
    # Cooperatively cancel before any signal. This covers TERM even before
    # the helper imports its module or the shell captures its birth stamp.
    (umask 077; set -C; : >"$_SPLASH_SYNC_DIR/cancelled") 2>/dev/null || [ -e "$_SPLASH_SYNC_DIR/cancelled" ] || return 1
    if [ -n "${_SPLASH_ACQUIRE_STAMP:-}" ] &&
       [ "$(LC_ALL=C ps -p "$_SPLASH_ACQUIRE_PID" -o lstart= 2>/dev/null)" = "$_SPLASH_ACQUIRE_STAMP" ] &&
       [ "$(LC_ALL=C ps -p "$_SPLASH_ACQUIRE_PID" -o ppid= 2>/dev/null | tr -d '[:space:]')" = "$_splash_owner" ]; then
      kill -TERM "$_SPLASH_ACQUIRE_PID" 2>/dev/null || true
    fi
    wait "$_SPLASH_ACQUIRE_PID" 2>/dev/null || true
    _SPLASH_ACQUIRE_PID= _SPLASH_ACQUIRE_STAMP=
  fi
  if [ -n "${_SPLASH_LEASE:-}" ]; then
    "$NODE_BIN" "$LIB_DIR/splash-runtime.js" release "$_splash_kind" "$_splash_state" "$_SPLASH_LEASE" || return 1
    _SPLASH_LEASE=
  fi
  if [ -n "${_SPLASH_SYNC_DIR:-}" ] && [ "${_SPLASH_SYNC_READY:-0}" -eq 1 ]; then
    rm -rf "$_SPLASH_SYNC_DIR"
  fi
  _SPLASH_SYNC_DIR= _SPLASH_SYNC_READY=0
}
