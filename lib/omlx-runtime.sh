#!/bin/sh
# Local oMLX runtime hook: validates loopback endpoint, auto-launches from
# OMLX_START_CMD or the user's local.omlx.serve.plist when down, waits through
# pinned-model preload (503 loading -> 200 healthy), and only reaps a session-owned child.
. "$ROOT_DIR/lib/local-runtime.sh"

omlx_model_plan() {
  _omlx_model=$1
  _omlx_url=${OMLX_URL:-http://127.0.0.1:8000}
  _omlx_url=${_omlx_url%/}
  [ -n "${NODE_BIN:-}" ] || die 'oMLX runtime requires Node.js'
  _omlx_url=$("$NODE_BIN" -e '
    const u=new URL(process.argv[1]);
    if(u.protocol!=="http:" || u.hostname!=="127.0.0.1" || u.username || u.password || u.pathname!=="/" || u.search || u.hash || !u.port)process.exit(1);
    process.stdout.write(u.origin);
  ' "$_omlx_url") || die 'OMLX_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port'
  _omlx_timeout=${OMLX_START_TIMEOUT_S:-180}
  case $_omlx_timeout in
    ''|0*|*[!0-9]*|?????*) die 'OMLX_START_TIMEOUT_S must be an integer from 1 to 3600' ;;
  esac
  [ "$_omlx_timeout" -ge 1 ] && [ "$_omlx_timeout" -le 3600 ] || die 'OMLX_START_TIMEOUT_S must be an integer from 1 to 3600'
  _omlx_port=${_omlx_url##*:}
  BASE_URL=$_omlx_url
  HEALTH_CHECK_URL="$BASE_URL/health"
  MODEL_SERVICE=omlx
}

_omlx_probe_health() {
  _omlx_raw=$(curl --noproxy '*' -sS --max-time 5 -w '\n%{http_code}' "$BASE_URL/health" 2>/dev/null) || {
    printf '%s' unreachable
    return 0
  }
  printf '%s' "$_omlx_raw" | "$NODE_BIN" -e '
    let s="";
    process.stdin.on("data",c=>s+=c);
    process.stdin.on("end",()=>{
      const idx=s.lastIndexOf("\n");
      if(idx<0){process.stdout.write("invalid");return;}
      const body=s.slice(0,idx), code=Number(s.slice(idx+1).trim());
      try{
        const h=JSON.parse(body);
        const isOmlx=h && typeof h==="object" && Object.hasOwn(h,"engine_pool") && Object.hasOwn(h,"default_model") && typeof h.pid==="number";
        if(isOmlx && code===200 && h.status==="healthy"){process.stdout.write("healthy");return;}
        if(isOmlx && code===503 && h.status==="loading"){process.stdout.write("loading");return;}
      }catch{}
      process.stdout.write("invalid");
    });
  '
}

_omlx_verify_catalog() {
  _omlx_catalog=$(curl --noproxy '*' -fsS --max-time 5 "$BASE_URL/v1/models" 2>/dev/null) || die "oMLX model catalog is unavailable at $BASE_URL/v1/models"
  _omlx_context=$(printf '%s' "$_omlx_catalog" | "$NODE_BIN" -e '
    let s="";
    process.stdin.on("data",c=>s+=c);
    process.stdin.on("end",()=>{
      try{
        const payload=JSON.parse(s);
        const requested=process.argv[1];
        const ceiling=Number(process.argv[2]);
        if(!Array.isArray(payload?.data) || payload.data.length>2048)process.exit(2);
        const match=payload.data.find(item=>item && item.id===requested);
        if(!match)process.exit(3);
        const raw=match.max_model_len ?? match.context_length;
        const n=Number(raw);
        if(Number.isSafeInteger(n) && n>0 && n<=1000000000){
          const bounded=Number.isSafeInteger(ceiling) && ceiling>0 ? Math.min(n,ceiling) : n;
          process.stdout.write(String(bounded));
        }
      }catch{process.exit(2);}
    });
  ' "$_omlx_model" "${CONTEXT_TOKENS:-}") || {
    _omlx_rc=$?
    if [ "$_omlx_rc" -eq 3 ]; then
      die "The selected model '$_omlx_model' is not exposed by oMLX at $BASE_URL"
    fi
    die "oMLX model metadata at $BASE_URL/v1/models is invalid"
  }
  if [ -n "$_omlx_context" ]; then RUNTIME_CONTEXT_TOKENS=$_omlx_context; fi
}

_omlx_build_plist_launcher() {
  _omlx_plist_file=$1 _omlx_launcher=$2 _omlx_expect_port=$3
  command -v plutil >/dev/null 2>&1 || return 1
  _omlx_plist_json=$(plutil -convert json -o - "$_omlx_plist_file" 2>/dev/null) || return 1
  printf '%s' "$_omlx_plist_json" | "$NODE_BIN" -e '
    const fs = require("node:fs");
    let s = "";
    process.stdin.on("data", c => s += c);
    process.stdin.on("end", () => {
      try {
        const doc = JSON.parse(s);
        const out = process.argv[1];
        const expectPort = process.argv[2];
        const argv = doc?.ProgramArguments;
        if (!Array.isArray(argv) || argv.length === 0 || argv.some(x => typeof x !== "string" || !x)) process.exit(1);
        fs.accessSync(argv[0], fs.constants.X_OK);
        const portIdx = argv.indexOf("--port");
        if (portIdx >= 0 && argv[portIdx + 1] !== expectPort) process.exit(2);
        const q = v => "\x27" + String(v).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
        const lines = ["#!/bin/sh", "set -eu"];
        if (typeof doc.WorkingDirectory === "string" && doc.WorkingDirectory && fs.existsSync(doc.WorkingDirectory)) {
          lines.push("cd " + q(doc.WorkingDirectory));
        }
        const env = doc.EnvironmentVariables;
        if (env && typeof env === "object" && !Array.isArray(env)) {
          for (const [k, v] of Object.entries(env)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || k === "OMLX_SUPERVISED") continue;
            lines.push("export " + k + "=" + q(v));
          }
        }
        lines.push("unset OMLX_SUPERVISED");
        lines.push("exec " + argv.map(q).join(" "));
        fs.writeFileSync(out, lines.join("\n") + "\n", {mode: 0o700});
      } catch { process.exit(1); }
    });
  ' "$_omlx_launcher" "$_omlx_expect_port"
}

omlx_start() {
  _OMLX_OWNED_PID= _OMLX_SESSION_DIR= _OMLX_TELEMETRY_PID= _OMLX_READY=0
  _omlx_state=$(_omlx_probe_health)
  case $_omlx_state in
    healthy)
      _omlx_verify_catalog
      _OMLX_READY=1
      _omlx_start_telemetry
      return 0
      ;;
    invalid)
      die "The configured endpoint $BASE_URL is not a running oMLX server"
      ;;
    unreachable)
      if [ -n "${OMLX_START_CMD:-}" ]; then
        _OMLX_SESSION_DIR=$(mktemp -d "${TMPDIR:-/tmp}/crouter-omlx-session.XXXXXX") || die 'Could not create oMLX session directory'
        chmod 700 "$_OMLX_SESSION_DIR"
        sh -c "$OMLX_START_CMD" </dev/null >"$_OMLX_SESSION_DIR/server.log" 2>&1 &
        _OMLX_OWNED_PID=$!
      else
        _omlx_plist=${OMLX_PLIST-$HOME/Library/LaunchAgents/local.omlx.serve.plist}
        if [ "${OMLX_AUTO_START:-1}" != 0 ] && [ -n "$_omlx_plist" ] && [ -f "$_omlx_plist" ]; then
          _OMLX_SESSION_DIR=$(mktemp -d "${TMPDIR:-/tmp}/crouter-omlx-session.XXXXXX") || die 'Could not create oMLX session directory'
          chmod 700 "$_OMLX_SESSION_DIR"
          _omlx_plist_rc=0
          _omlx_build_plist_launcher "$_omlx_plist" "$_OMLX_SESSION_DIR/launch.sh" "$_omlx_port" || _omlx_plist_rc=$?
          if [ "$_omlx_plist_rc" -eq 0 ]; then
            "$_OMLX_SESSION_DIR/launch.sh" </dev/null >"$_OMLX_SESSION_DIR/server.log" 2>&1 &
            _OMLX_OWNED_PID=$!
          else
            rm -rf "$_OMLX_SESSION_DIR"
            _OMLX_SESSION_DIR=
            if [ "$_omlx_plist_rc" -eq 2 ]; then
              die "oMLX is not reachable at $BASE_URL (LaunchAgent plist $_omlx_plist targets a different port); start oMLX or set OMLX_START_CMD"
            fi
            die "oMLX is not reachable at $BASE_URL (could not prepare launcher from $_omlx_plist); start oMLX or set OMLX_START_CMD"
          fi
        else
          die "oMLX is not reachable at $BASE_URL; start oMLX (e.g. launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.omlx.serve.plist or omlx serve) or set OMLX_URL / OMLX_START_CMD"
        fi
      fi
      ;;
    loading)
      ;;
  esac
  _omlx_ticks=$((_omlx_timeout * 4))
  _omlx_tick=0
  while [ "$_omlx_tick" -lt "$_omlx_ticks" ]; do
    if [ -n "$_OMLX_OWNED_PID" ] && ! kill -0 "$_OMLX_OWNED_PID" 2>/dev/null; then
      die "oMLX exited before becoming ready; inspect $_OMLX_SESSION_DIR/server.log"
    fi
    _omlx_state=$(_omlx_probe_health)
    case $_omlx_state in
      healthy)
        _omlx_verify_catalog
        _OMLX_READY=1
        _omlx_start_telemetry
        return 0
        ;;
      invalid)
        die "The configured endpoint $BASE_URL is not a running oMLX server"
        ;;
      unreachable)
        if [ -z "$_OMLX_OWNED_PID" ]; then
          die "oMLX stopped while loading at $BASE_URL"
        fi
        ;;
      loading)
        ;;
    esac
    _omlx_tick=$((_omlx_tick + 1))
    sleep 0.25
  done
  if [ -n "$_OMLX_SESSION_DIR" ]; then
    die "oMLX at $BASE_URL did not become ready within ${_omlx_timeout}s; inspect $_OMLX_SESSION_DIR/server.log"
  fi
  die "oMLX at $BASE_URL did not become ready within ${_omlx_timeout}s"
}

_omlx_start_telemetry() {
  [ "${OMLX_METRICS:-1}" != 0 ] || return 0
  [ -f "$ROOT_DIR/lib/omlx-telemetry.py" ] || return 0
  _omlx_py=${OMLX_PYTHON:-python3}
  command -v "$_omlx_py" >/dev/null 2>&1 || return 0
  _omlx_metrics_dir=${OMLX_METRICS_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/omlx-metrics}
  if [ -n "${_OMLX_SESSION_DIR:-}" ]; then
    _omlx_log_file="$_OMLX_SESSION_DIR/server.log"
    _omlx_tel_err="$_OMLX_SESSION_DIR/telemetry.log"
  else
    _omlx_log_file=${OMLX_LOG_FILE:-$HOME/.omlx/omlx.log}
    _omlx_tel_err=/dev/null
  fi
  _omlx_tel_flags=
  if [ "${OMLX_METRICS_NO_HARDWARE:-0}" = 1 ]; then _omlx_tel_flags=--no-hardware; fi
  # shellcheck disable=SC2086
  "$_omlx_py" "$ROOT_DIR/lib/omlx-telemetry.py" record \
    --url "$BASE_URL" --log "$_omlx_log_file" --out-dir "$_omlx_metrics_dir" \
    --watch-pid "$$" $_omlx_tel_flags </dev/null >"$_omlx_tel_err" 2>&1 &
  _OMLX_TELEMETRY_PID=$!
}

omlx_stop() {
  if [ -n "${_OMLX_TELEMETRY_PID:-}" ]; then
    stop_reap_pid "$_OMLX_TELEMETRY_PID"
    _OMLX_TELEMETRY_PID=
  fi
  if [ -n "${_OMLX_OWNED_PID:-}" ]; then
    stop_reap_pid "$_OMLX_OWNED_PID"
    _OMLX_OWNED_PID=
  fi
  if [ -n "${_OMLX_SESSION_DIR:-}" ] && [ "${_OMLX_READY:-0}" = 1 ]; then
    rm -rf "$_OMLX_SESSION_DIR"
    _OMLX_SESSION_DIR=
  fi
}
