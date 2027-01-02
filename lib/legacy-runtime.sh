#!/bin/sh
# Shared lifecycle of the retained fixed-port native presets. Planning never
# calls these helpers. Capture owned child births separately from borrowed
# same-user listeners; only the former may be reaped on cancellation.
. "${LIB_DIR:-${ROOT_DIR:-.}/lib}/local-runtime.sh"

legacy_helper() {
  "${NODE_BIN:-node}" "$ROOT_DIR/lib/legacy-local-runtime.js" "$@"
}

legacy_stop_one() {
  [ -n "${1:-}" ] || return 0
  _legacy_stop_pid=$1
  _legacy_stop_record=${2:-}
  if [ -z "$_legacy_stop_record" ]; then
    # TERM may have arrived before the parent's initial birth capture.
    # A live non-child is never ours; wait can only reap our own child.
    _legacy_stop_record=$(legacy_helper child "$_legacy_stop_pid" "$_legacy_owner" 2>/dev/null) || {
      if kill -0 "$_legacy_stop_pid" 2>/dev/null; then return 1; fi
      wait "$_legacy_stop_pid" 2>/dev/null || true
      return 0
    }
  fi
  legacy_helper stop "$_legacy_stop_record" "$_legacy_owner" >/dev/null || return 1
  wait "$_legacy_stop_pid" 2>/dev/null || true
}

legacy_runtime_stop() {
  _legacy_stop_rc=0
  if legacy_stop_one "${_legacy_proxy_pid:-}" "${_legacy_proxy_child:-}"; then
    _legacy_proxy_pid= _legacy_proxy_child=
  else _legacy_stop_rc=1; fi
  if legacy_stop_one "${_legacy_native_pid:-}" "${_legacy_native_child:-}"; then
    _legacy_native_pid= _legacy_native_child=
  else _legacy_stop_rc=1; fi
  _LEGACY_READY=
  return "$_legacy_stop_rc"
}

legacy_runtime_start() {
  _legacy_provider=$1 _legacy_dir=$2 _legacy_model=$3 _legacy_context=$4
  _legacy_native_port=$5 _legacy_adapter_port=$6 _legacy_attempts=$7 _legacy_label=$8
  _legacy_owner=${_local_self:-$$}
  _legacy_proxy_pid= _legacy_proxy_child= _legacy_native_pid= _legacy_native_child= _LEGACY_READY=
  _legacy_status=0
  legacy_helper listener "$_legacy_adapter_port" >/dev/null || _legacy_status=$?
  # Status 3 is the only checked absence/retry result. An import crash,
  # missing helper, interruption or unknown inspection result is not empty.
  if [ "$_legacy_status" -ne 3 ]; then
    if [ "$_legacy_provider" = bonsai ]; then
      if [ "$_legacy_status" -eq 0 ]; then die "Bonsai adapter port $_legacy_adapter_port is already owned by another session"; fi
      die "Bonsai adapter port $_legacy_adapter_port is occupied or ownership cannot be verified"
    fi
    if [ "$_legacy_status" -eq 0 ] &&
       _legacy_native=$(legacy_helper native "$_legacy_provider" "$_legacy_dir" "$_legacy_model" "$_legacy_context") &&
       _LEGACY_READY=$(legacy_helper adapter "$_legacy_native"); then
      _legacy_bound=$(legacy_helper bound "$_LEGACY_READY") || die "Invalid reused $_legacy_label adapter binding"
      if [ "$_legacy_bound" = false ]; then
        info "Reusing compatible existing $_legacy_label adapter; this session did not establish its native-hop binding. Existing process left running."
      fi
      return 0
    fi
    die "$_legacy_label adapter port $_legacy_adapter_port is already owned by an incompatible or unverifiable service"
  fi

  _legacy_status=0
  _legacy_native=$(legacy_helper native "$_legacy_provider" "$_legacy_dir" "$_legacy_model" "$_legacy_context") || _legacy_status=$?
  if [ "$_legacy_status" -ne 0 ] && [ "$_legacy_status" -ne 3 ]; then
    case $_legacy_provider in
      bonsai) die 'Bonsai native service on port 8081 cannot be verified as the selected Bonsai 2.5 model owned by this user' ;;
      mlx-vlm) die 'Inkling native service on port 8082 cannot be verified as runtime/model' ;;
      llama-cpp) die 'llama.cpp native service on port 8085 cannot be verified as the configured Inkling Unbound model and context' ;;
    esac
  elif [ "$_legacy_status" -eq 3 ]; then
    case $_legacy_provider in
      bonsai)
        _legacy_log_name=bonsai
        if [ -x "$_legacy_dir/scripts/start_bonsai25_agent_server.sh" ]; then
          nohup "$_legacy_dir/scripts/start_bonsai25_agent_server.sh" >>/tmp/crouter-bonsai-native.log 2>&1 &
        else
          [ -x "$_legacy_dir/scripts/start_mlx_server.sh" ] || die "Bonsai native launcher not found in $_legacy_dir"
          BONSAI_FAMILY=bonsai25 BONSAI_MODEL=27B PORT=8081 nohup "$_legacy_dir/scripts/start_mlx_server.sh" >>/tmp/crouter-bonsai-native.log 2>&1 &
        fi ;;
      mlx-vlm|llama-cpp)
        case $_legacy_provider in mlx-vlm) _legacy_log_name=inkling ;; *) _legacy_log_name=llama-cpp ;; esac
        [ -x "$_legacy_dir/start-server.sh" ] || die "$_legacy_label native launcher not found in $_legacy_dir"
        nohup "$_legacy_dir/start-server.sh" >>"/tmp/crouter-$_legacy_log_name-native.log" 2>&1 & ;;
    esac
    _legacy_native_pid=$!
    _legacy_native_child=$(legacy_helper child "$_legacy_native_pid" "$_legacy_owner") ||
      die "$_legacy_label native startup child ownership cannot be verified"
    _legacy_wait=0
    _legacy_native=
    while [ "$_legacy_wait" -lt "$_legacy_attempts" ]; do
      _legacy_status=0
      _legacy_native=$(legacy_helper native "$_legacy_provider" "$_legacy_dir" "$_legacy_model" "$_legacy_context" "$_legacy_native_child") || _legacy_status=$?
      [ "$_legacy_status" -ne 0 ] || break
      [ "$_legacy_status" -eq 3 ] || break
      kill -0 "$_legacy_native_pid" 2>/dev/null || break
      _legacy_wait=$((_legacy_wait + 1))
      sleep 1
    done
    [ "$_legacy_status" -eq 0 ] && [ -n "$_legacy_native" ] || die "$_legacy_label native service failed to become ready on port $_legacy_native_port; see /tmp/crouter-$_legacy_log_name-native.log"
  fi

  case $_legacy_provider in bonsai) _legacy_log_name=bonsai ;; mlx-vlm) _legacy_log_name=inkling ;; *) _legacy_log_name=llama-cpp ;; esac
  _legacy_upstream=$(legacy_helper upstream "$_legacy_native") || die 'Invalid native upstream model binding'
  MLX_INHERIT_DEFAULTS=1 MLX_HEARTBEAT_INTERVAL_MS=60000 MLX_PROXY_PORT="$_legacy_adapter_port" \
    MLX_UPSTREAM_HOST=127.0.0.1 MLX_UPSTREAM_PORT="$_legacy_native_port" MLX_MODEL="$_legacy_model" \
    MLX_UPSTREAM_MODEL="$_legacy_upstream" CROUTER_LEGACY_NATIVE_BINDING="$_legacy_native" \
    nohup node "$ROOT_DIR/lib/anthropic-openai-proxy.mjs" --legacy-runtime >>"/tmp/crouter-$_legacy_log_name-proxy.log" 2>&1 &
  _legacy_proxy_pid=$!
  _legacy_proxy_child=$(legacy_helper child "$_legacy_proxy_pid" "$_legacy_owner") ||
    die "$_legacy_label adapter failed to start and prove session ownership at $BASE_URL"
  for _legacy_try in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$_legacy_proxy_pid" 2>/dev/null || break
    _legacy_status=0
    _LEGACY_READY=$(legacy_helper adapter "$_legacy_native" "$_legacy_proxy_child") || _legacy_status=$?
    if [ "$_legacy_status" -eq 0 ]; then
      _legacy_bound=$(legacy_helper bound "$_LEGACY_READY") || break
      [ "$_legacy_bound" = true ] && return 0
      break
    fi
    [ "$_legacy_status" -eq 3 ] || break
    sleep 0.2
  done
  die "$_legacy_label adapter failed to start and prove session ownership at $BASE_URL"
}
