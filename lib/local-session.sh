#!/bin/sh
# Run an existing local provider hook in an owned worker while Claude opens.
# The worker inherits the sealed plan and owns the original cleanup globals.
local_session_worker() {
  # Install cleanup traps before waiting for registration so an early SIGTERM
  # right after worker.json is written still runs POST_STOP deterministically.
  _local_guard=
  _local_guard_stamp=
  _local_self=
  _local_worker_cleaned=0
  _local_worker_cleanup() {
    [ "$_local_worker_cleaned" -eq 0 ] || return 0
    _local_worker_cleaned=1
    trap '' INT TERM HUP
    if [ -n "$_local_guard" ]; then
      # The guard may have already exited after noticing parent death. Never
      # signal a recycled PID. A cooperative marker also handles TERM arriving
      # before the worker has captured its guard's birth stamp.
      if (umask 077; set -C; : >"$_LOCAL_SESSION_DIR/guard-stop") 2>/dev/null || [ -e "$_LOCAL_SESSION_DIR/guard-stop" ]; then
        if [ -n "$_local_guard_stamp" ] && [ -n "$_local_self" ] &&
           [ "$(LC_ALL=C ps -p "$_local_guard" -o lstart= 2>/dev/null)" = "$_local_guard_stamp" ] &&
           [ "$(LC_ALL=C ps -p "$_local_guard" -o ppid= 2>/dev/null | tr -d '[:space:]')" = "$_local_self" ]; then
          kill "$_local_guard" 2>/dev/null || true
        fi
        wait "$_local_guard" 2>/dev/null || true
      else
        : >"$_LOCAL_SESSION_DIR/cleanup-failed"
      fi
    fi
    [ -s "$_LOCAL_SESSION_DIR/backend.json" ] || : >"$_LOCAL_SESSION_DIR/failed"
    if [ -n "$_LOCAL_SYNC_POST_STOP" ]; then
      if command -v crouter_safe_eval >/dev/null 2>&1; then
        crouter_safe_eval "$_LOCAL_SYNC_POST_STOP" "POST_STOP" || : >"$_LOCAL_SESSION_DIR/cleanup-failed"
      else
        : >"$_LOCAL_SESSION_DIR/cleanup-failed"
      fi
    fi
  }
  trap '_local_worker_cleanup' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  # Registration and the worker guard also cover a parent killed before the
  # registration file is published. A zombie parent is no longer a live owner.
  _local_parent_alive() {
    [ "$(LC_ALL=C ps -p "$_LOCAL_PARENT_PID" -o lstart= 2>/dev/null)" = "$_LOCAL_PARENT_STAMP" ] || return 1
    _local_parent_state=$(LC_ALL=C ps -p "$_LOCAL_PARENT_PID" -o stat= 2>/dev/null) || return 1
    case $_local_parent_state in ''|*Z*) return 1 ;; esac
    return 0
  }
  # A command substitution may have its own transient shell PID. Consume the
  # verified actual job PID registered atomically by the parent.
  _local_registration_wait=0
  while [ ! -s "$_LOCAL_SESSION_DIR/worker.json" ]; do
    [ ! -e "$_LOCAL_SESSION_DIR/cancelled" ] && _local_parent_alive || exit 1
    _local_registration_wait=$((_local_registration_wait + 1))
    [ "$_local_registration_wait" -lt 200 ] || exit 1
    sleep 0.05
  done
  [ ! -e "$_LOCAL_SESSION_DIR/cancelled" ] || exit 1
  _local_self=$("$NODE_BIN" "$LIB_DIR/splash-session.js" worker-pid "$_LOCAL_SESSION_DIR" "$_LOCAL_PARENT_PID") || exit 1
  case $_local_self in ''|*[!0-9]*) exit 1 ;; esac
  _local_self_stamp=$(LC_ALL=C ps -p "$_local_self" -o lstart=) || exit 1
  (
    while [ ! -e "$_LOCAL_SESSION_DIR/guard-stop" ] && _local_parent_alive; do sleep 1; done
    if [ ! -e "$_LOCAL_SESSION_DIR/guard-stop" ] && [ "$(LC_ALL=C ps -p "$_local_self" -o lstart= 2>/dev/null)" = "$_local_self_stamp" ]; then kill -TERM "$_local_self" 2>/dev/null || true; fi
  ) &
  _local_guard=$!
  _local_guard_stamp=$(LC_ALL=C ps -p "$_local_guard" -o lstart= 2>/dev/null) || _local_guard_stamp=
  [ ! -e "$_LOCAL_SESSION_DIR/cancelled" ] && _local_parent_alive || exit 1
  if [ -n "$_LOCAL_SYNC_PRE_START" ]; then
    if command -v crouter_safe_eval >/dev/null 2>&1; then
      crouter_safe_eval "$_LOCAL_SYNC_PRE_START" "PRE_START" || exit 1
    else
      exit 1
    fi
  fi
  _local_registered_result=
  if [ -n "${_LOCAL_REGISTERED_GATE_TOKEN:-}" ]; then
    [ -n "${_LOCAL_MODEL_SESSION:-}" ] || exit 1
    _local_registered_result=$_LOCAL_MODEL_SESSION/result.json
  fi
  "$NODE_BIN" -e '
    const fs=require("fs"),path=require("path");
    const [dir,url,context,model,service,adapterFile,registeredFile,snapshot,legacy]=process.argv.slice(1);
    const file=path.join(dir,"backend.json"),result={url,context:context?Number(context):null,model,service};
    if(service==="songe"){
      if(!adapterFile)process.exit(1);
      result.adapter=JSON.parse(fs.readFileSync(adapterFile,"utf8"));
    }
    if(registeredFile)result.registered=require(snapshot).readJsonSync(registeredFile);
    if(legacy)result.legacy=JSON.parse(legacy);
    fs.writeFileSync(file+".tmp",JSON.stringify(result),{mode:0o600});
    fs.renameSync(file+".tmp",file);
  ' "$_LOCAL_SESSION_DIR" "${_local_adapter_url:-$BASE_URL}" "${RUNTIME_CONTEXT_TOKENS:-$CONTEXT_TOKENS}" "$LAUNCH_MODEL" "$MODEL_SERVICE" "${_SONGE_ADAPTER_RECORD:-}" "$_local_registered_result" "$LIB_DIR/registry-snapshot.js" "${_LEGACY_READY:-}" || exit 1
  if [ "$MODEL_SERVICE" = songe ] && [ -n "${_SONGE_PROXY_PID:-}" ]; then
    # The private Songe listener is this worker's actual child. An unexpected
    # exit invalidates the worker too; the gate independently checks its birth.
    wait "$_SONGE_PROXY_PID" 2>/dev/null || true
    exit 1
  fi
  while :; do sleep 1 & wait "$!"; done
}

local_session_start() {
  _LOCAL_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-local-session.XXXXXX") || die 'Could not create local provider session'
  chmod 700 "$_LOCAL_SESSION_DIR"
  _LOCAL_REGISTERED_GATE_TOKEN=
  if [ -n "${_LOCAL_MODEL_PLAN:-}" ]; then
    # Bind the gate to the parent's selected plan and exact token before the
    # startup worker can publish a result. Neither accepts an arbitrary lease.
    (umask 077; printf '%s' "$_LOCAL_MODEL_PLAN" >"$_LOCAL_SESSION_DIR/plan.json") || die 'Could not save registered local session plan'
    _LOCAL_REGISTERED_GATE_TOKEN=$("$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomUUID())') || die 'Could not allocate local session lease claim'
  fi
  _LOCAL_SYNC_PRE_START=$PRE_START
  _LOCAL_SYNC_POST_STOP=$POST_STOP
  export _LOCAL_SYNC_PRE_START _LOCAL_SYNC_POST_STOP
  _LOCAL_WORKER_PID=
  _LOCAL_GATE_PID=
  POST_STOP=local_session_stop
  _LOCAL_PARENT_PID=$$
  export _LOCAL_PARENT_PID
  _LOCAL_PARENT_STAMP=$(LC_ALL=C ps -p "$$" -o lstart=) || die 'Could not identify local session owner'
  export _LOCAL_PARENT_STAMP
  local_session_worker </dev/null >"$_LOCAL_SESSION_DIR/startup.log" 2>&1 &
  _LOCAL_WORKER_PID=$!
  "$NODE_BIN" "$LIB_DIR/splash-session.js" register "$_LOCAL_SESSION_DIR" worker "$_LOCAL_WORKER_PID" "$$" || die "Local provider worker exited before registration; inspect $_LOCAL_SESSION_DIR/startup.log"
  set -- wait "$_LOCAL_SESSION_DIR" "$_LOCAL_WORKER_PID" "$$" "$BASE_URL" "$CONTEXT_TOKENS" "$LAUNCH_MODEL"
  if [ "$PROVIDER_NAME" = songe ]; then
    set -- "$@" songe-dynamic
  elif [ -n "$_LOCAL_REGISTERED_GATE_TOKEN" ]; then
    set -- "$@" registered "$_LOCAL_MODEL_STATE" "$_LOCAL_REGISTERED_GATE_TOKEN"
  else
    # Only the actual built-in provider hooks publish a legacy binding; a
    # custom compatibility hook retains the generic fixed-endpoint contract.
    case "$PROVIDER_NAME:$PRE_START" in
      bonsai:bonsai_start|mlx-vlm:inkling_start|llama-cpp:llama_cpp_start)
        set -- "$@" legacy "$PROVIDER_NAME" ;;
    esac
  fi
  "$NODE_BIN" "$LIB_DIR/splash-session.js" "$@" \
    </dev/null >"$_LOCAL_SESSION_DIR/gate.log" 2>&1 &
  _LOCAL_GATE_PID=$!
  "$NODE_BIN" "$LIB_DIR/splash-session.js" register "$_LOCAL_SESSION_DIR" gate "$_LOCAL_GATE_PID" "$$" || die "Local waiting endpoint exited before registration; inspect $_LOCAL_SESSION_DIR/startup.log and gate.log"
  _local_checks=0
  while [ ! -s "$_LOCAL_SESSION_DIR/frontend.json" ]; do
    if ! kill -0 "$_LOCAL_GATE_PID" 2>/dev/null; then
      die "Local waiting endpoint failed; inspect $_LOCAL_SESSION_DIR/startup.log and gate.log"
    fi
    _local_checks=$((_local_checks + 1))
    [ "$_local_checks" -lt 200 ] || die 'Local waiting endpoint startup timed out'
    sleep 0.05
  done
  _local_adapter_url=$("$NODE_BIN" -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    if(!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(r.url))process.exit(1);process.stdout.write(r.url);
  ' "$_LOCAL_SESSION_DIR/frontend.json") || die 'Invalid local waiting endpoint'
  info "$PROVIDER_NAME: opening Claude; requests wait until the selected local model is ready."
}

local_session_stop() {
  [ -n "${_LOCAL_SESSION_DIR:-}" ] || return 0
  (umask 077; set -C; : >"$_LOCAL_SESSION_DIR/cancelled") 2>/dev/null || [ -e "$_LOCAL_SESSION_DIR/cancelled" ] || return 1
  # The parent-side stop helper verifies both registered children, including
  # the worker if the gate crashed or exited before running its own cleanup.
  _local_worker_registered=0
  _local_gate_registered=0
  [ ! -s "$_LOCAL_SESSION_DIR/worker.json" ] || _local_worker_registered=1
  if [ -s "$_LOCAL_SESSION_DIR/gate.json" ] || [ -s "$_LOCAL_SESSION_DIR/owner.json" ]; then _local_gate_registered=1; fi
  "$NODE_BIN" "$LIB_DIR/splash-session.js" stop "$_LOCAL_SESSION_DIR" || return 1
  _local_worker_rc=0
  if [ "$_local_worker_registered" -eq 1 ] && [ -n "${_LOCAL_WORKER_PID:-}" ]; then
    wait "$_LOCAL_WORKER_PID" 2>/dev/null || _local_worker_rc=$?
  fi
  if [ "$_local_gate_registered" -eq 1 ] && [ -n "${_LOCAL_GATE_PID:-}" ]; then
    wait "$_LOCAL_GATE_PID" 2>/dev/null || true
  fi
  # Never wait indefinitely or erase diagnostics for an unregistered child;
  # parent-identity checks/worker guard terminate it before starting native work.
  # Keep evidence for early/late startup failure, validation or cleanup failure.
  if [ "$_local_worker_registered" -eq 1 ] && [ "$_local_gate_registered" -eq 1 ] &&
     [ ! -e "$_LOCAL_SESSION_DIR/cleanup-failed" ] && [ ! -e "$_LOCAL_SESSION_DIR/startup-failed" ] &&
     [ -s "$_LOCAL_SESSION_DIR/backend.json" ] && [ -s "$_LOCAL_SESSION_DIR/frontend.json" ] &&
     { [ "$_local_worker_rc" -eq 0 ] || [ "$_local_worker_rc" -eq 143 ] || [ "$_local_worker_rc" -eq 129 ]; }; then
    rm -rf "$_LOCAL_SESSION_DIR"
  fi
  _LOCAL_SESSION_DIR=
  _LOCAL_WORKER_PID=
  _LOCAL_GATE_PID=
}
