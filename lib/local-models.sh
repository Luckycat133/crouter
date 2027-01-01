#!/bin/sh
# Shared model-profile planning; native legacy launchers remain model presets.
local_models_config_path() {
  _lmcp_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  if [ -n "$_lmcp_node" ]; then
    "$_lmcp_node" "$ROOT_DIR/lib/local-model-profiles.js" path
  else
    printf '%s' "${CROUTER_LOCAL_MODELS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/crouter/local-models.json}"
  fi
}
local_models_revision() {
  _lmr_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_lmr_node" ] || die 'Local model profiles require Node.js'
  "$_lmr_node" "$ROOT_DIR/lib/local-model-profiles.js" revision
}
local_models_catalog() {
  _LOCAL_LEGACY_MODELS="$MODEL $MODEL_OPUS $MODEL_SONNET $MODEL_HAIKU $MODEL_SUBAGENT $MODEL_ALIASES"
  _lmc_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  _lmc_exec=$(command -v "$_lmc_node" 2>/dev/null || true)
  if [ -z "$_lmc_exec" ] || [ ! -x "$_lmc_exec" ]; then
    # Passive native metadata/doctor remains usable without Node only when
    # no explicit registry exists and the ordinary default is absent.
    _lmc_base=${XDG_CONFIG_HOME:-${HOME:+$HOME/.config}}
    _lmc_file=${_lmc_base:+$_lmc_base/crouter/local-models.json}
    [ -z "${CROUTER_LOCAL_MODELS_FILE:-}" ] && { [ -z "$_lmc_file" ] || { [ ! -e "$_lmc_file" ] && [ ! -L "$_lmc_file" ]; }; } && return 0
    die 'Local model profiles require Node.js'
  fi
  # Two bounded fields: a revision, then space-separated validated public IDs.
  # Do not use a shell -f test; the JS reader resolves the same path templates
  # as registration/selection and rejects broken or interrupted storage.
  _lmc_record=$("$_lmc_node" "$ROOT_DIR/lib/local-model-profiles.js" snapshot "$PROVIDER_NAME") || die 'Invalid local model profiles'
  IFS='	' read -r _LOCAL_PROFILE_REVISION _LOCAL_REGISTERED_IDS <<EOF
$_lmc_record
EOF
  case $_LOCAL_PROFILE_REVISION in ''|*[!a-f0-9]*) die 'Invalid local model profile revision' ;; esac
  [ "${#_LOCAL_PROFILE_REVISION}" -eq 64 ] || die 'Invalid local model profile revision'
  for _lmc_expected in "${_LOCAL_EXPECTED_REVISION:-}" "${CROUTER_EXPECTED_LOCAL_PROFILE_REVISION:-}"; do
    [ -z "$_lmc_expected" ] || [ "$_lmc_expected" = "$_LOCAL_PROFILE_REVISION" ] || die 'Local model configuration changed since catalog selection; retry'
  done
  [ -n "$_LOCAL_REGISTERED_IDS" ] || return 0
  # Keep legacy shell tables for legacy presets only. Registered metadata is
  # consumed by Node with the tiny revision, not a potentially megabyte-sized
  # environment value. Exact registered IDs also override retired presets.
  _lmc_endpoints= _lmc_contexts= _lmc_blocked=
  case $- in *f*) _lmc_glob_restore=0 ;; *) _lmc_glob_restore=1; set -f ;; esac
  for _lmc_pair in ${MODEL_ENDPOINT_OVERRIDES:-}; do
    case " $_LOCAL_REGISTERED_IDS " in *" ${_lmc_pair%%=*} "*) ;; *) _lmc_endpoints="${_lmc_endpoints:+$_lmc_endpoints }$_lmc_pair" ;; esac
  done
  for _lmc_pair in ${MODEL_CONTEXT_OVERRIDES:-}; do
    case " $_LOCAL_REGISTERED_IDS " in *" ${_lmc_pair%%=*} "*) ;; *) _lmc_contexts="${_lmc_contexts:+$_lmc_contexts }$_lmc_pair" ;; esac
  done
  for _lmc_id in ${MODEL_BLOCKED_IDS:-}; do
    case " $_LOCAL_REGISTERED_IDS " in *" $_lmc_id "*) ;; *) _lmc_blocked="${_lmc_blocked:+$_lmc_blocked }$_lmc_id" ;; esac
  done
  [ "$_lmc_glob_restore" -eq 0 ] || set +f
  MODEL_ENDPOINT_OVERRIDES=$_lmc_endpoints MODEL_CONTEXT_OVERRIDES=$_lmc_contexts MODEL_BLOCKED_IDS=$_lmc_blocked
}
local_model_plan_field() {
  printf '%s' "$_LOCAL_MODEL_PLAN" | "$_LOCAL_MODELS_NODE" -e '
    let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{
      const v=JSON.parse(s)[process.argv[1]];if(v!==null&&v!==undefined)process.stdout.write(String(v));
    });
  ' "$1"
}
local_model_plan() {
  _LOCAL_MODEL_PLAN= _LOCAL_REGISTERED_GATE_TOKEN=
  _LOCAL_MODELS_NODE=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_LOCAL_MODELS_NODE" ] || die 'Local model profiles require Node.js'
  _local_profile_rc=0
  [ -n "${_LOCAL_PROFILE_REVISION:-}" ] || die 'Local model profile snapshot is missing; retry'
  _LOCAL_MODEL_PLAN=$("$_LOCAL_MODELS_NODE" "$ROOT_DIR/lib/local-model-profiles.js" resolve "$PROVIDER_NAME" "$1" "$_LOCAL_PROFILE_REVISION") || _local_profile_rc=$?
  if [ "$_local_profile_rc" -eq 3 ]; then
    _LOCAL_MODEL_PLAN=
    case $PROVIDER_NAME:$1 in
      mlx-vlm:inkling-2-mini|mlx-vlm:inkling-2-mini:latest|llama-cpp:inkling-2-mini-unbound-v3|bonsai:ternary-bonsai-2.5-27b|splash:inkling-2-mini|splash:inkling-2-mini-unbound-v3|splash:hauhau/qwen3.6-35b-a3b|splash:splash/qwen3.8-27b|splash:splash-huihui/qwen3.8-27b|splash:splash/qwen4-35b-a3b)
        "$_LOCAL_LEGACY_MODEL_SETUP" "$1"; return $? ;;
      *) die "No local source is registered for '$1'; add its model profile to $(local_models_config_path)" ;;
    esac
  fi
  [ "$_local_profile_rc" -eq 0 ] || die 'Could not resolve the selected local model profile'
  _local_backend=$(local_model_plan_field backend) || return 1
  _local_port=$(local_model_plan_field nativePort) || return 1
  if [ "$_local_backend" != splash ]; then _local_port=$(local_model_plan_field adapterPort) || return 1; fi
  BASE_URL=http://127.0.0.1:$_local_port
  HEALTH_CHECK_URL=$BASE_URL/health
  [ "$_local_backend" != splash ] || HEALTH_CHECK_URL=$BASE_URL/ready
  CONTEXT_TOKENS=$(local_model_plan_field contextTokens) || return 1
  MAX_OUTPUT_TOKENS=$(local_model_plan_field maxOutputTokens) || return 1
  EFFORT=$(local_model_plan_field effort) || return 1
  CLIENT_OUTPUT_TOKENS= AUTO_COMPACT_TOKENS=
  MODEL_SERVICE=local-$_local_backend
  PRE_START=local_model_start
  POST_STOP=local_model_stop
  _LOCAL_MODEL_STATE=${CROUTER_LOCAL_RUNTIME_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/local-models}
}
local_model_start() {
  _LOCAL_MODEL_LEASE= _LOCAL_MODEL_KEY= _LOCAL_MODEL_ACQUIRE_PID= _LOCAL_MODEL_READY=0
  _LOCAL_MODEL_SESSION=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-local-model.XXXXXX") || die 'Could not create local model lease session'
  chmod 700 "$_LOCAL_MODEL_SESSION"
  printf '%s' "$_LOCAL_MODEL_PLAN" >"$_LOCAL_MODEL_SESSION/plan.json"
  # Allocate the exact lease token before launching the helper. Cleanup can
  # release this claim even if a cancelled acquisition never returned a full
  # result document. The private claim remains with failed startup diagnostics.
  _local_claim=$("$_LOCAL_MODELS_NODE" -e '
    const fs=require("fs"),path=require("path"),crypto=require("crypto");
    const dir=process.argv[1],p=JSON.parse(fs.readFileSync(path.join(dir,"plan.json"),"utf8"));
    const key=require(process.argv[2]).modelKey(p),lease=process.argv[3]||crypto.randomUUID();
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(lease))process.exit(1);
    fs.writeFileSync(path.join(dir,"claim.json"),JSON.stringify({key,lease}),{mode:0o600,flag:"wx"});
    process.stdout.write(key+" "+lease);
  ' "$_LOCAL_MODEL_SESSION" "$ROOT_DIR/lib/local-runtime-registry.js" "${_LOCAL_REGISTERED_GATE_TOKEN:-}") || return 1
  _LOCAL_MODEL_KEY=${_local_claim%% *}
  _LOCAL_MODEL_LEASE=${_local_claim#* }
  # The early-entry worker has a parent-registered PID; synchronous starts
  # run in the original crouter process. Neither uses a substitution PPID.
  _local_lease_owner=${_local_self:-$$}
  "$_LOCAL_MODELS_NODE" "$ROOT_DIR/lib/local-model-runtime.js" acquire "$_LOCAL_MODEL_STATE" "$_local_lease_owner" "$_LOCAL_MODEL_LEASE" \
    <"$_LOCAL_MODEL_SESSION/plan.json" >"$_LOCAL_MODEL_SESSION/result.json" 2>"$_LOCAL_MODEL_SESSION/error.log" &
  _LOCAL_MODEL_ACQUIRE_PID=$!
  wait "$_LOCAL_MODEL_ACQUIRE_PID" || die "Local model startup failed; inspect $_LOCAL_MODEL_SESSION/error.log"
  _LOCAL_MODEL_ACQUIRE_PID=
  # Consume one checked handoff, not independent fields from unchecked JSON.
  # In a gated launch the parent also knows the same preallocated token.
  _local_verified=$("$_LOCAL_MODELS_NODE" "$ROOT_DIR/lib/local-runtime-lease.js" verify-result \
    "$_LOCAL_MODEL_SESSION/result.json" "$_LOCAL_MODEL_SESSION/plan.json" "$_LOCAL_MODEL_STATE" "$_LOCAL_MODEL_LEASE" "$_local_lease_owner" 2>>"$_LOCAL_MODEL_SESSION/error.log") || die "Invalid local model lease result; inspect $_LOCAL_MODEL_SESSION/error.log"
  IFS='	' read -r RUNTIME_CONTEXT_TOKENS _local_adapter_url <<EOF
$_local_verified
EOF
  [ "$RUNTIME_CONTEXT_TOKENS" != '-' ] || RUNTIME_CONTEXT_TOKENS=
  _LOCAL_MODEL_READY=1
}
local_model_stop() {
  [ -n "${_LOCAL_MODEL_SESSION:-}" ] || return 0
  if [ -n "${_LOCAL_MODEL_ACQUIRE_PID:-}" ]; then
    # This shell still owns the unreaped acquisition child.
    kill -TERM "$_LOCAL_MODEL_ACQUIRE_PID" 2>/dev/null || true
    wait "$_LOCAL_MODEL_ACQUIRE_PID" 2>/dev/null || true
    _LOCAL_MODEL_ACQUIRE_PID=
  fi
  if [ -n "${_LOCAL_MODEL_KEY:-}" ] && [ -n "${_LOCAL_MODEL_LEASE:-}" ]; then
    "$_LOCAL_MODELS_NODE" "$ROOT_DIR/lib/local-model-runtime.js" release "$_LOCAL_MODEL_STATE" "$_LOCAL_MODEL_KEY" "$_LOCAL_MODEL_LEASE" || return 1
  fi
  # A failed/incomplete startup keeps the plan, exact claim and diagnostics.
  # Only a confirmed ready session with successful release is disposable.
  if [ "${_LOCAL_MODEL_READY:-0}" -eq 1 ]; then
    rm -rf "$_LOCAL_MODEL_SESSION"
  fi
  _LOCAL_MODEL_SESSION= _LOCAL_MODEL_LEASE= _LOCAL_MODEL_KEY= _LOCAL_MODEL_READY=0
}
