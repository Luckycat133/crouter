#!/bin/sh
splash_model_plan() {
  _splash_mmproj=
  case $1 in
    inkling-2-mini)
      _splash_kind=inkling
      _splash_port=${_splash_inkling_port:-11570}
      _splash_target=${SPLASH_INKLING_MODEL_DIR:-$HOME/.local/share/splash/models/Inkling-2-Mini}
      _splash_draft=${SPLASH_INKLING_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Inkling-2-Mini-DFlash2}
      ;;
    hauhau/qwen3.6-35b-a3b)
      _splash_kind=qwen36
      _splash_port=${_splash_qwen36_port:-11571}
      _splash_target=${SPLASH_QWEN36_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX}
      _splash_draft=${SPLASH_QWEN36_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.6-35B-A3B-DFlash2}
      ;;
    splash/qwen3.8-27b)
      _splash_kind=qwen38
      _splash_port=${_splash_qwen38_port:-11572}
      _splash_target=${SPLASH_QWEN38_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.8-27B-EigenLabs-4bit-mtp}
      _splash_draft=${SPLASH_QWEN38_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.8-27B-DFlash2}
      ;;
    splash-huihui/qwen3.8-27b)
      _splash_kind=qwen38-huihui
      _splash_port=${_splash_qwen38_huihui_port:-11573}
      _splash_target=${SPLASH_QWEN38_HUIHUI_MODEL_DIR:-$HOME/.local/share/splash/models/Qwen3.8-27B-Huihui-Abliterated-MLX-4bit/4bit}
      _splash_draft=${SPLASH_QWEN38_HUIHUI_DRAFT_DIR:-${SPLASH_QWEN38_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Qwen3.8-27B-DFlash2}}
      ;;
    inkling-2-mini-unbound-v3)
      _splash_kind=inkling-unbound
      _splash_port=${_splash_inkling_unbound_port:-11574}
      _splash_target=${SPLASH_INKLING_UNBOUND_MODEL_FILE:-$HOME/.local/share/splash/models/Inkling-2-Mini-Unbound-v3-GGUF/Inkling-2-Mini-Unbound-v3-Q4_K_M.gguf}
      _splash_draft=${SPLASH_INKLING_UNBOUND_DRAFT_DIR:-${SPLASH_INKLING_DRAFT_DIR:-$HOME/.local/share/splash/drafts/Inkling-2-Mini-DFlash2}}
      _splash_mmproj=${SPLASH_INKLING_UNBOUND_MMPROJ_FILE:-$HOME/.local/share/splash/models/Inkling-2-Mini-Unbound-v3-GGUF/mmproj-Inkling-2-Mini-Q8_0.gguf}
      ;;
    splash/qwen4-35b-a3b)
      _splash_kind=qwen4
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
  _SPLASH_LEASE=
  set -- "$_splash_kind" "$_splash_state" "$_splash_model" "$_splash_target" "$_splash_draft" "$_splash_port" "$CONTEXT_TOKENS" "$$" "$_splash_binary" "$_splash_wait"
  if [ -n "$_splash_mmproj" ]; then set -- "$@" "$_splash_mmproj"; fi
  _splash_result=$("$NODE_BIN" "$LIB_DIR/splash-runtime.js" acquire "$@") || die 'Splash could not start the selected local model'
  _SPLASH_LEASE=$(printf '%s' "$_splash_result" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).lease))') || die 'Invalid Splash lease result'
  RUNTIME_CONTEXT_TOKENS=$(printf '%s' "$_splash_result" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).context)))') || die 'Invalid Splash context result'
  _local_adapter_url=$BASE_URL
}
splash_start() {
  _SPLASH_SESSION_DIR=
  _SPLASH_SESSION_PID=
  _SPLASH_LEASE=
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
      # An interrupt can arrive before Node imports its module. Do not wait
      # for an unregistered child or delete its directory; its parent watch
      # will clean up once this crouter process exits.
      return 0
    fi
    if "$NODE_BIN" "$LIB_DIR/splash-session.js" stop "$_SPLASH_SESSION_DIR"; then
      if [ -n "${_SPLASH_SESSION_PID:-}" ]; then wait "$_SPLASH_SESSION_PID" 2>/dev/null || true; fi
      if [ -s "$_SPLASH_SESSION_DIR/frontend.json" ] && [ ! -e "$_SPLASH_SESSION_DIR/startup-failed" ] && [ ! -e "$_SPLASH_SESSION_DIR/cleanup-failed" ]; then
        rm -rf "$_SPLASH_SESSION_DIR"
      fi
      _SPLASH_SESSION_DIR=
      _SPLASH_SESSION_PID=
    fi
  fi
  if [ -n "${_SPLASH_LEASE:-}" ]; then
    "$NODE_BIN" "$LIB_DIR/splash-runtime.js" release "$_splash_kind" "$_splash_state" "$_SPLASH_LEASE" || true
    _SPLASH_LEASE=
  fi
}
