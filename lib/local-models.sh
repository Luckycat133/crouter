#!/bin/sh
# Shared model-profile planning; native legacy launchers remain model presets.
local_models_config_path() {
  printf '%s' "${CROUTER_LOCAL_MODELS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/crouter/local-models.json}"
}
local_models_catalog() {
  _lmc_file=$(local_models_config_path)
  [ -f "$_lmc_file" ] || return 0
  _lmc_node=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_lmc_node" ] || die 'Local model profiles require Node.js'
  _lmc_data=$("$_lmc_node" "$ROOT_DIR/lib/local-model-profiles.js" catalog "$PROVIDER_NAME") || die 'Invalid local model profiles'
  _lmc_ids=$(printf '%s' "$_lmc_data" | "$_lmc_node" -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).map(x=>x.id).join(" ")))') || return 1
  _LOCAL_REGISTERED_IDS=$_lmc_ids
  MODEL_ALIASES="${MODEL_ALIASES:+$MODEL_ALIASES }$_lmc_ids"
  case $- in *f*) _lmc_glob_restore=0 ;; *) _lmc_glob_restore=1; set -f ;; esac
  for _lmc_id in $_lmc_ids; do
    _lmc_endpoints=
    for _lmc_pair in ${MODEL_ENDPOINT_OVERRIDES:-}; do
      [ "${_lmc_pair%%=*}" = "$_lmc_id" ] || _lmc_endpoints="${_lmc_endpoints:+$_lmc_endpoints }$_lmc_pair"
    done
    MODEL_ENDPOINT_OVERRIDES=$_lmc_endpoints
    _lmc_contexts=
    for _lmc_pair in ${MODEL_CONTEXT_OVERRIDES:-}; do
      [ "${_lmc_pair%%=*}" = "$_lmc_id" ] || _lmc_contexts="${_lmc_contexts:+$_lmc_contexts }$_lmc_pair"
    done
    MODEL_CONTEXT_OVERRIDES=$_lmc_contexts
  done
  [ "$_lmc_glob_restore" -eq 0 ] || set +f
  _lmc_endpoints=$(printf '%s' "$_lmc_data" | "$_lmc_node" -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).map(x=>x.id+"="+x.url).join(" ")))') || return 1
  MODEL_ENDPOINT_OVERRIDES="${MODEL_ENDPOINT_OVERRIDES:+$MODEL_ENDPOINT_OVERRIDES }$_lmc_endpoints"
  _lmc_contexts=$(printf '%s' "$_lmc_data" | "$_lmc_node" -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).filter(x=>x.contextTokens!==null).map(x=>x.id+"="+x.contextTokens).join(" ")))') || return 1
  MODEL_CONTEXT_OVERRIDES="${MODEL_CONTEXT_OVERRIDES:+$MODEL_CONTEXT_OVERRIDES }$_lmc_contexts"
}
local_model_plan_field() {
  printf '%s' "$_LOCAL_MODEL_PLAN" | "$_LOCAL_MODELS_NODE" -e '
    let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{
      const v=JSON.parse(s)[process.argv[1]];if(v!==null&&v!==undefined)process.stdout.write(String(v));
    });
  ' "$1"
}
local_model_plan() {
  _LOCAL_MODEL_PLAN=
  _LOCAL_MODELS_NODE=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
  [ -n "$_LOCAL_MODELS_NODE" ] || die 'Local model profiles require Node.js'
  _local_profile_rc=0
  _LOCAL_MODEL_PLAN=$("$_LOCAL_MODELS_NODE" "$ROOT_DIR/lib/local-model-profiles.js" resolve "$PROVIDER_NAME" "$1") || _local_profile_rc=$?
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
  # Explicit registry profiles replace only this model's legacy ceiling.
  _local_contexts=
  case $- in *f*) _local_glob_restore=0 ;; *) _local_glob_restore=1; set -f ;; esac
  for _local_pair in ${MODEL_CONTEXT_OVERRIDES:-}; do
    [ "${_local_pair%%=*}" = "$1" ] || _local_contexts="${_local_contexts:+$_local_contexts }$_local_pair"
  done
  MODEL_CONTEXT_OVERRIDES=$_local_contexts
  [ "$_local_glob_restore" -eq 0 ] || set +f
  MODEL_SERVICE=local-$_local_backend
  PRE_START=local_model_start
  POST_STOP=local_model_stop
  _LOCAL_MODEL_STATE=${CROUTER_LOCAL_RUNTIME_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/local-models}
}
local_model_result_field() {
  "$_LOCAL_MODELS_NODE" -e '
    const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]];
    if(v!==null&&v!==undefined)process.stdout.write(String(v));
  ' "$_LOCAL_MODEL_SESSION/result.json" "$1"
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
    const key=require(process.argv[2]).modelKey(p),lease=crypto.randomUUID();
    fs.writeFileSync(path.join(dir,"claim.json"),JSON.stringify({key,lease}),{mode:0o600,flag:"wx"});
    process.stdout.write(key+" "+lease);
  ' "$_LOCAL_MODEL_SESSION" "$ROOT_DIR/lib/local-runtime-registry.js") || return 1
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
  [ "$(local_model_result_field key)" = "$_LOCAL_MODEL_KEY" ] &&
    [ "$(local_model_result_field lease)" = "$_LOCAL_MODEL_LEASE" ] || die "Invalid local model lease result; inspect $_LOCAL_MODEL_SESSION/error.log"
  RUNTIME_CONTEXT_TOKENS=$(local_model_result_field context) || return 1
  _local_adapter_url=$(local_model_result_field url) || return 1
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
