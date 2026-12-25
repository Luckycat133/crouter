#!/bin/sh
# Run an existing local provider hook in an owned worker while Claude opens.
# The worker inherits the sealed plan and owns the original cleanup globals.
local_session_worker() {
  # Install cleanup traps before waiting for registration so an early SIGTERM
  # right after worker.json is written still runs POST_STOP deterministically.
  _local_guard=
  _local_worker_cleaned=0
  _local_worker_cleanup() {
    [ "$_local_worker_cleaned" -eq 0 ] || return 0
    _local_worker_cleaned=1
    trap '' INT TERM
    if [ -n "$_local_guard" ]; then kill "$_local_guard" 2>/dev/null || true; wait "$_local_guard" 2>/dev/null || true; fi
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
  # A command substitution may have its own transient shell PID. Consume the
  # actual job PID registered by the parent instead of deriving it through it.
  _local_registration_wait=0
  while [ ! -s "$_LOCAL_SESSION_DIR/worker.json" ]; do
    _local_registration_wait=$((_local_registration_wait + 1))
    [ "$_local_registration_wait" -lt 200 ] || exit 1
    sleep 0.05
  done
  _local_self=$("$NODE_BIN" -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid))' "$_LOCAL_SESSION_DIR/worker.json") || exit 1
  case $_local_self in ''|*[!0-9]*) exit 1 ;; esac
  _local_self_stamp=$(LC_ALL=C ps -p "$_local_self" -o lstart=) || exit 1
  (
    while [ "$(LC_ALL=C ps -p "$_LOCAL_PARENT_PID" -o lstart= 2>/dev/null)" = "$_LOCAL_PARENT_STAMP" ]; do sleep 1; done
    if [ "$(LC_ALL=C ps -p "$_local_self" -o lstart= 2>/dev/null)" = "$_local_self_stamp" ]; then kill -TERM "$_local_self" 2>/dev/null || true; fi
  ) &
  _local_guard=$!
  if [ -n "$_LOCAL_SYNC_PRE_START" ]; then
    if command -v crouter_safe_eval >/dev/null 2>&1; then
      crouter_safe_eval "$_LOCAL_SYNC_PRE_START" "PRE_START" || exit 1
    else
      exit 1
    fi
  fi
  "$NODE_BIN" -e '
    const fs=require("fs"),path=require("path");
    const [dir,url,context,model,service]=process.argv.slice(1);
    const file=path.join(dir,"backend.json");
    fs.writeFileSync(file+".tmp",JSON.stringify({url,context:context?Number(context):null,model,service}),{mode:0o600});
    fs.renameSync(file+".tmp",file);
  ' "$_LOCAL_SESSION_DIR" "${_local_adapter_url:-$BASE_URL}" "${RUNTIME_CONTEXT_TOKENS:-$CONTEXT_TOKENS}" "$LAUNCH_MODEL" "$MODEL_SERVICE" || exit 1
  while :; do sleep 1 & wait "$!"; done
}

local_session_start() {
  _LOCAL_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-local-session.XXXXXX") || die 'Could not create local provider session'
  chmod 700 "$_LOCAL_SESSION_DIR"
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
  "$NODE_BIN" -e '
    const fs=require("fs"),cp=require("child_process");const [dir,pid,parent]=process.argv.slice(1);
    const stamp=cp.execFileSync("ps",["-p",pid,"-o","lstart="],{encoding:"utf8",env:{...process.env,LC_ALL:"C",LANG:"C"}}).trim();
    fs.writeFileSync(dir+"/worker.json",JSON.stringify({pid:Number(pid),parent:Number(parent),stamp}),{mode:0o600});
  ' "$_LOCAL_SESSION_DIR" "$_LOCAL_WORKER_PID" "$$" || die 'Local provider worker exited before registration'
  set -- wait "$_LOCAL_SESSION_DIR" "$_LOCAL_WORKER_PID" "$$" "$BASE_URL" "$CONTEXT_TOKENS" "$LAUNCH_MODEL"
  if [ "$PROVIDER_NAME" = songe ]; then set -- "$@" songe-dynamic; fi
  "$NODE_BIN" "$LIB_DIR/splash-session.js" "$@" \
    </dev/null >"$_LOCAL_SESSION_DIR/gate.log" 2>&1 &
  _LOCAL_GATE_PID=$!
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
  if [ -s "$_LOCAL_SESSION_DIR/owner.json" ]; then
    "$NODE_BIN" "$LIB_DIR/splash-session.js" stop "$_LOCAL_SESSION_DIR" || return 1
  else
    # An early interrupt may precede the gate's import. Signal only this
    # parent's recorded worker after matching its birth stamp and PPID.
    if [ -s "$_LOCAL_SESSION_DIR/worker.json" ]; then
      "$NODE_BIN" -e '
        const fs=require("fs"),cp=require("child_process");
        const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
        const read=field=>cp.execFileSync("ps",["-p",String(r.pid),"-o",field+"="],{encoding:"utf8",env:{...process.env,LC_ALL:"C",LANG:"C"}}).trim();
        try {if(read("lstart")!==r.stamp||Number(read("ppid"))!==process.ppid||r.parent!==process.ppid)throw Error("Local worker identity changed");process.kill(r.pid,"SIGTERM");}
        catch(e){try{process.kill(r.pid,0);}catch(gone){if(gone.code==="ESRCH")process.exit(0);}throw e;}
      ' "$_LOCAL_SESSION_DIR/worker.json" || return 1
    else
      # The worker guard will stop its owner if this parent exits before
      # registration. Preserve the private diagnostics rather than guessing.
      return 0
    fi
  fi
  _local_worker_rc=0
  [ -z "${_LOCAL_WORKER_PID:-}" ] || wait "$_LOCAL_WORKER_PID" 2>/dev/null || _local_worker_rc=$?
  [ -z "${_LOCAL_GATE_PID:-}" ] || wait "$_LOCAL_GATE_PID" 2>/dev/null || true
  # Keep evidence when startup or cleanup failed. A requested TERM is normal.
  if [ ! -e "$_LOCAL_SESSION_DIR/cleanup-failed" ] && [ -s "$_LOCAL_SESSION_DIR/backend.json" ] && { [ "$_local_worker_rc" -eq 0 ] || [ "$_local_worker_rc" -eq 143 ]; }; then
    rm -rf "$_LOCAL_SESSION_DIR"
  fi
  _LOCAL_SESSION_DIR=
  _LOCAL_WORKER_PID=
  _LOCAL_GATE_PID=
}
