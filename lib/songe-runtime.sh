#!/bin/sh
songe_model_plan() {
  _songe_model=$1
  _songe_upstream_model=$1
  if [ "$1" = "$MODEL" ] && [ -n "${SONGE_UPSTREAM_MODEL:-}" ]; then
    _songe_upstream_model=$SONGE_UPSTREAM_MODEL
  fi
  _songe_url=${SONGE_URL:-http://127.0.0.1:7613}
  _songe_url=${_songe_url%/}
  _songe_port=$("$NODE_BIN" -e '
    const u=new URL(process.argv[1]);
    if(u.protocol!=="http:" || u.hostname!=="127.0.0.1" || u.username || u.password || u.pathname!=="/" || u.search || u.hash || !u.port)process.exit(1);
    process.stdout.write(u.port);
  ' "$_songe_url") || die 'SONGE_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port'
  _songe_uses_splash=0
  if [ -n "${SONGE_SPLASH_MODEL:-}" ] && [ "$SONGE_SPLASH_MODEL" = "$1" ]; then
    splash_model_plan "$1"
    _songe_splash_url=$BASE_URL
    _songe_uses_splash=1
  fi
  BASE_URL=http://127.0.0.1:7614
  HEALTH_CHECK_URL=
  MODEL_SERVICE=songe
}

songe_start() {
  _SONGE_PROXY_PID= _SONGE_SESSION_DIR= _SONGE_ADAPTER_READY=0
  _SPLASH_LEASE=
  if [ "$_songe_uses_splash" = 1 ]; then
    _songe_python=${SONGE_PYTHON:-python3}
    _songe_config=${SONGE_CONFIG_FILE:-}
    if [ -z "$_songe_config" ]; then
      case $(uname -s) in
        Darwin) _songe_config="$HOME/Library/Application Support/songe/config.toml" ;;
        *) _songe_config="${XDG_DATA_HOME:-$HOME/.local/share}/songe/config.toml" ;;
      esac
    fi
    "$_songe_python" "$LIB_DIR/songe-binding.py" "$_songe_config" "$_songe_model" "$_songe_splash_url" "$_songe_upstream_model" "$_songe_url" >/dev/null || die 'Songe/Splash binding could not be verified'
  fi
  _songe_service=$(curl -fsS --max-time 5 "$_songe_url/api/state?service=1") || die "Songe is not reachable at $_songe_url; start its configured service"
  printf '%s' "$_songe_service" | "$NODE_BIN" -e '
    let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{
      try{const h=JSON.parse(s);process.exit(h.schema===1&&h.service_running===true&&typeof h.service_version==="string"&&h.service_version&&typeof h.installation_id==="string"&&h.installation_id?0:1);}catch{process.exit(1);}
    });
  ' || die 'The configured endpoint is not a running Songe installation'
  _songe_catalog=$(curl -fsS --max-time 5 "$_songe_url/v1/models") || die 'Songe model catalog is unavailable'
  _songe_upstream_model=$(printf '%s' "$_songe_catalog" | "$NODE_BIN" "$LIB_DIR/songe-models.js" resolve "$_songe_model" "$_songe_upstream_model") || die 'The selected model is not exposed by Songe, or its alias binding is invalid'
  _songe_context=$(printf '%s' "$_songe_catalog" | "$NODE_BIN" "$LIB_DIR/songe-models.js" context "$_songe_model" "$_songe_upstream_model" "${CONTEXT_TOKENS:-}") || die 'Songe model context metadata is invalid'
  if [ -n "$_songe_context" ]; then RUNTIME_CONTEXT_TOKENS=$_songe_context; fi
  if [ "$_songe_uses_splash" = 1 ]; then
    # The same managed Splash lifecycle owns sources, defaults and leases.
    # Songe itself never starts a second MLX server for this serve-only binding.
    splash_start_sync
  fi
  _SONGE_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-songe-session.XXXXXX") || die 'Could not create Songe adapter session'
  chmod 700 "$_SONGE_SESSION_DIR"
  _songe_adapter_port=$("$NODE_BIN" -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();});') || die 'Could not choose Songe adapter port'
  MLX_INHERIT_DEFAULTS=1 MLX_HEARTBEAT_INTERVAL_MS=60000 MLX_PROXY_HOST=127.0.0.1 MLX_PROXY_PORT="$_songe_adapter_port" MLX_UPSTREAM_HOST=127.0.0.1 MLX_UPSTREAM_PORT="$_songe_port" MLX_MODEL="$_songe_model" MLX_UPSTREAM_MODEL="$_songe_upstream_model" \
    "$NODE_BIN" "$LIB_DIR/anthropic-openai-proxy.mjs" </dev/null >"$_SONGE_SESSION_DIR/adapter.log" 2>&1 &
  _SONGE_PROXY_PID=$!
  _local_adapter_url=http://127.0.0.1:$_songe_adapter_port
  for _songe_try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    kill -0 "$_SONGE_PROXY_PID" 2>/dev/null || die "Songe adapter exited; inspect $_SONGE_SESSION_DIR/adapter.log"
    _songe_health=$(curl -fsS --max-time 1 "$_local_adapter_url/health" 2>/dev/null || true)
    if printf '%s' "$_songe_health" | "$NODE_BIN" -e '
      let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{
        try{const h=JSON.parse(s);process.exit(h.service==="crouter-mlx-anthropic-adapter"&&h.model===process.argv[1]&&h.upstream==="127.0.0.1:"+process.argv[2]&&h.inherit_defaults===true?0:1);}catch{process.exit(1);}
      });
    ' "$_songe_model" "$_songe_port"; then _SONGE_ADAPTER_READY=1; return 0; fi
    sleep 0.1
  done
  die "Songe adapter did not become ready; inspect $_SONGE_SESSION_DIR/adapter.log"
}

songe_stop() {
  if [ -n "${_SONGE_PROXY_PID:-}" ]; then
    kill -TERM "$_SONGE_PROXY_PID" 2>/dev/null || true
    wait "$_SONGE_PROXY_PID" 2>/dev/null || true
    _SONGE_PROXY_PID=
  fi
  if [ -n "${_SONGE_SESSION_DIR:-}" ] && [ "${_SONGE_ADAPTER_READY:-0}" = 1 ]; then
    rm -rf "$_SONGE_SESSION_DIR"
    _SONGE_SESSION_DIR=
  fi
  if [ "${_songe_uses_splash:-0}" = 1 ]; then splash_stop; fi
}
