#!/bin/sh
# Local oMLX native metadata, startup and private owned-child lifecycle.

omlx_origin() {
  _oo_url=${1%/}
  case $_oo_url in http://127.0.0.1:*) _oo_port=${_oo_url#http://127.0.0.1:} ;; *) return 1 ;; esac
  case $_oo_port in ''|0*|*[!0-9]*|??????*) return 1 ;; esac
  [ "$_oo_port" -le 65535 ] || return 1
  printf 'http://127.0.0.1:%s' "$_oo_port"
}

omlx_model_plan() {
  _omlx_model=$1
  [ -n "${NODE_BIN:-}" ] || die 'oMLX runtime requires Node.js'
  BASE_URL=$(omlx_origin "${OMLX_URL:-http://127.0.0.1:8000}") || die 'OMLX_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port'
  _omlx_timeout=${OMLX_START_TIMEOUT_S:-180}
  case $_omlx_timeout in
    ''|0*|*[!0-9]*|?????*) die 'OMLX_START_TIMEOUT_S must be an integer from 1 to 3600' ;;
  esac
  [ "$_omlx_timeout" -ge 1 ] && [ "$_omlx_timeout" -le 3600 ] || die 'OMLX_START_TIMEOUT_S must be an integer from 1 to 3600'
  _omlx_port=${BASE_URL##*:}
  HEALTH_CHECK_URL="$BASE_URL/health"
  MODEL_SERVICE=omlx
}

_omlx_helper() {
  "$NODE_BIN" "$ROOT_DIR/lib/omlx-metadata.js" "$@"
}

omlx_check_health() {
  [ -n "${NODE_BIN:-}" ] || return 1
  _oc_health=$(_omlx_helper probe "$BASE_URL") || return 1
  case $_oc_health in healthy\ *) return 0 ;; *) return 1 ;; esac
}

_omlx_private_directory() {
  [ -z "${_OMLX_SESSION_DIR:-}" ] || return 0
  _OMLX_SESSION_DIR=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/crouter-omlx-session.XXXXXX") || die 'Could not create oMLX session directory'
  chmod 700 "$_OMLX_SESSION_DIR"
  _omlx_helper init "$_OMLX_SESSION_DIR" || die 'Could not verify oMLX session directory'
}

# No executable starts until its direct parent publishes the verified birth
# record. A signal arriving before publication leaves a cancelled gate, not
# an untracked engine. The configured command remains an explicit local
# foreground command; wrappers that daemonize are not owned.
_omlx_spawn_owned() {
  _os_role=$1 _os_log=$2
  shift 2
  (
    _os_ticks=0
    while [ ! -s "$_OMLX_SESSION_DIR/$_os_role.json" ]; do
      [ ! -e "$_OMLX_SESSION_DIR/cancelled" ] || exit 1
      _os_ticks=$((_os_ticks+1))
      [ "$_os_ticks" -lt 200 ] || exit 1
      sleep 0.05
    done
    _omlx_helper gate "$_OMLX_SESSION_DIR" "$_os_role" || exit 1
    exec "$@"
  ) </dev/null >"$_os_log" 2>&1 &
  _os_pid=$!
  case $_os_role in server) _OMLX_OWNED_PID=$_os_pid ;; telemetry) _OMLX_TELEMETRY_PID=$_os_pid ;; esac
  _omlx_helper register "$_OMLX_SESSION_DIR" "$_os_role" "$_os_pid"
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
        if (!require("node:path").isAbsolute(argv[0])) process.exit(1);
        fs.accessSync(argv[0], fs.constants.X_OK);
        const ports=[],hosts=[];
        for(let i=1;i<argv.length;i++){
          if(argv[i]==="--port")ports.push(argv[++i]);
          else if(argv[i].startsWith("--port="))ports.push(argv[i].slice(7));
          else if(argv[i]==="--host")hosts.push(argv[++i]);
          else if(argv[i].startsWith("--host="))hosts.push(argv[i].slice(7));
        }
        if(ports.length>1 || (ports.length?ports[0]:"8000")!==expectPort)process.exit(2);
        if(hosts.length>1 || hosts.some(host=>host!=="127.0.0.1"&&host!=="localhost"))process.exit(1);
        const q = v => "\x27" + String(v).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
        const lines = ["#!/bin/sh", "set -eu"];
        if (typeof doc.WorkingDirectory === "string" && doc.WorkingDirectory && fs.existsSync(doc.WorkingDirectory)) {
          lines.push("cd " + q(doc.WorkingDirectory));
        }
        const env = doc.EnvironmentVariables;
        if (env && typeof env === "object" && !Array.isArray(env)) {
          for (const [k, v] of Object.entries(env)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || k === "OMLX_SUPERVISED") continue;
            if (typeof v !== "string" || v.includes("\x00")) process.exit(1);
            lines.push("export " + k + "=" + q(v));
          }
        }
        lines.push("unset OMLX_SUPERVISED");
        lines.push("exec " + argv.map(q).join(" "));
        fs.writeFileSync(out, lines.join("\n") + "\n", {mode: 0o700, flag: "wx"});
      } catch { process.exit(1); }
    });
  ' "$_omlx_launcher" "$_omlx_expect_port"
}

omlx_start() {
  _OMLX_OWNED_PID= _OMLX_SESSION_DIR= _OMLX_TELEMETRY_PID= _OMLX_READY=0 _OMLX_TELEMETRY_FAILED=0
  _omlx_py= _omlx_metrics_dir= _OMLX_RESERVED=0
  _omlx_owner_root=${XDG_STATE_HOME:-$HOME/.local/state}/crouter/omlx-runtime
  _omlx_helper reservation-check "$_omlx_owner_root" "$BASE_URL" || die 'oMLX session ownership is unavailable'
  _omlx_deadline=$(_omlx_helper deadline "$_omlx_timeout") || die 'Could not establish oMLX startup deadline'
  _omlx_health=$(_omlx_helper probe "$BASE_URL" "$_omlx_deadline") || die 'Could not probe oMLX metadata'
  _omlx_state=${_omlx_health%% *}
  _omlx_expected_pid=
  case $_omlx_state in
    healthy|loading) _omlx_expected_pid=${_omlx_health#* } ;;
    invalid) die "The configured endpoint $BASE_URL is not a running oMLX server" ;;
    unverified) die "The configured oMLX endpoint $BASE_URL is unverified or timed out; refusing auto-start" ;;
    unreachable)
      [ "${OMLX_AUTO_START:-1}" != 0 ] || die "oMLX is not reachable at $BASE_URL; auto-start is disabled"
      _omlx_plist=${OMLX_PLIST-$HOME/Library/LaunchAgents/local.omlx.serve.plist}
      if [ -z "${OMLX_START_CMD:-}" ] && { [ -z "$_omlx_plist" ] || [ ! -f "$_omlx_plist" ]; }; then
        die "oMLX is not reachable at $BASE_URL; start oMLX or set OMLX_URL / OMLX_START_CMD"
      fi
      _omlx_private_directory
      _omlx_helper reserve "$_omlx_owner_root" "$BASE_URL" "$_OMLX_SESSION_DIR" || die 'oMLX session ownership is unavailable'
      _OMLX_RESERVED=1
      # A persistent external listener may have appeared while the private
      # port reservation was acquired. Recheck before executing anything.
      _omlx_health=$(_omlx_helper probe "$BASE_URL" "$_omlx_deadline") || die 'Could not recheck oMLX metadata'
      case ${_omlx_health%% *} in
        healthy|loading)
          _omlx_expected_pid=${_omlx_health#* }
          _omlx_helper release "$_omlx_owner_root" "$BASE_URL" "$_OMLX_SESSION_DIR" || die 'oMLX ownership could not be retired'
          _OMLX_RESERVED=0
          ;;
        unreachable)
          if [ -n "${OMLX_START_CMD:-}" ]; then
            _omlx_spawn_owned server "$_OMLX_SESSION_DIR/server.log" sh -c "$OMLX_START_CMD" || die "oMLX child registration failed; inspect $_OMLX_SESSION_DIR/server.log"
          else
            _omlx_plist_rc=0
            _omlx_build_plist_launcher "$_omlx_plist" "$_OMLX_SESSION_DIR/launch.sh" "$_omlx_port" || _omlx_plist_rc=$?
            if [ "$_omlx_plist_rc" -eq 2 ]; then
              die "oMLX is not reachable at $BASE_URL (LaunchAgent plist $_omlx_plist targets a different port); start oMLX or set OMLX_START_CMD"
            elif [ "$_omlx_plist_rc" -ne 0 ]; then
              die "oMLX is not reachable at $BASE_URL (could not prepare launcher from $_omlx_plist); start oMLX or set OMLX_START_CMD"
            fi
            _omlx_spawn_owned server "$_OMLX_SESSION_DIR/server.log" "$_OMLX_SESSION_DIR/launch.sh" || die "oMLX child registration failed; inspect $_OMLX_SESSION_DIR/server.log"
          fi
          ;;
        *) die 'oMLX endpoint changed or became unverified before auto-start' ;;
      esac
      ;;
    *) die 'Invalid oMLX metadata probe' ;;
  esac
  _omlx_owner_dir=
  [ -z "$_OMLX_OWNED_PID" ] || _omlx_owner_dir=$_OMLX_SESSION_DIR
  _omlx_context=$(_omlx_helper ready "$BASE_URL" "$_omlx_model" "${CONTEXT_TOKENS:-}" "$_omlx_deadline" "$_omlx_expected_pid" "$_omlx_owner_dir") || {
    [ -z "$_OMLX_SESSION_DIR" ] || die "oMLX startup failed; inspect $_OMLX_SESSION_DIR/server.log"
    die "oMLX at $BASE_URL did not become ready within ${_omlx_timeout}s or its metadata could not be verified"
  }
  if [ -n "$_omlx_context" ]; then RUNTIME_CONTEXT_TOKENS=$_omlx_context; fi
  _OMLX_READY=1
  _omlx_start_telemetry
}

_omlx_start_telemetry() {
  [ "${OMLX_METRICS:-1}" != 0 ] || return 0
  [ -f "$ROOT_DIR/lib/omlx-telemetry.py" ] || return 0
  _omlx_py=${OMLX_PYTHON:-python3}
  command -v "$_omlx_py" >/dev/null 2>&1 || return 0
  _omlx_private_directory
  _omlx_metrics_dir=${OMLX_METRICS_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crouter/omlx-metrics}
  if [ -n "${_OMLX_OWNED_PID:-}" ]; then _omlx_log_file="$_OMLX_SESSION_DIR/server.log"
  else _omlx_log_file=${OMLX_LOG_FILE:-$HOME/.omlx/omlx.log}; fi
  # In an interactive local startup worker, $$ is the original caller, not
  # necessarily this worker. Its registered child identity is authoritative.
  _omlx_watch=${_local_self:-$$}
  set -- "$_omlx_py" "$ROOT_DIR/lib/omlx-telemetry.py" record --url "$BASE_URL" --log "$_omlx_log_file" --out-dir "$_omlx_metrics_dir" --watch-pid "$_omlx_watch"
  [ "${OMLX_METRICS_NO_HARDWARE:-0}" != 1 ] || set -- "$@" --no-hardware
  # Recording is optional; keep its diagnostic and allow the verified
  # native launch rather than turn a telemetry failure into a model failure.
  _omlx_spawn_owned telemetry "$_OMLX_SESSION_DIR/telemetry.log" "$@" || _OMLX_TELEMETRY_FAILED=1
  return 0
}

omlx_stop() {
  [ -n "${_OMLX_SESSION_DIR:-}" ] || return 0
  _omlx_helper cancel "$_OMLX_SESSION_DIR" || return 1
  _omlx_stop_failed=0 _omlx_had_owned=0 _omlx_server_stopped=1
  # Stop the owned producer first, so the telemetry recorder can drain its
  # final complete log records before closing its private lease.
  if [ -n "${_OMLX_OWNED_PID:-}" ]; then
    _omlx_had_owned=1
    if _omlx_helper stop "$_OMLX_SESSION_DIR" server; then
      wait "$_OMLX_OWNED_PID" 2>/dev/null || true
      _OMLX_OWNED_PID=
    else _omlx_stop_failed=1 _omlx_server_stopped=0; fi
  fi
  if [ "${_OMLX_RESERVED:-0}" = 1 ] && [ "$_omlx_server_stopped" -eq 1 ]; then
    if _omlx_helper release "$_omlx_owner_root" "$BASE_URL" "$_OMLX_SESSION_DIR"; then _OMLX_RESERVED=0
    else _omlx_stop_failed=1; fi
  fi
  if [ -n "${_OMLX_TELEMETRY_PID:-}" ]; then
    if _omlx_helper stop "$_OMLX_SESSION_DIR" telemetry; then
      wait "$_OMLX_TELEMETRY_PID" 2>/dev/null || true
      _OMLX_TELEMETRY_PID=
    else _omlx_stop_failed=1; fi
  fi
  # The recorder can exit or be cancelled immediately after launch. Backfill
  # the now-closed owned log through the same durable dedup ledger before
  # discarding it. No hardware probing is performed by ingest.
  if [ "$_omlx_stop_failed" -eq 0 ] && [ "$_omlx_had_owned" -eq 1 ] &&
     [ "${_OMLX_READY:-0}" = 1 ] && [ -n "${_omlx_py:-}" ] && [ -n "${_omlx_metrics_dir:-}" ]; then
    "$_omlx_py" "$ROOT_DIR/lib/omlx-telemetry.py" ingest --log "$_OMLX_SESSION_DIR/server.log" \
      --out-dir "$_omlx_metrics_dir" >>"$_OMLX_SESSION_DIR/telemetry.log" 2>&1 || _OMLX_TELEMETRY_FAILED=1
  fi
  if [ "$_omlx_stop_failed" -eq 0 ] && [ "${_OMLX_READY:-0}" = 1 ] && [ "${_OMLX_TELEMETRY_FAILED:-0}" = 0 ]; then
    _omlx_helper cleanup "$_OMLX_SESSION_DIR" || return 1
    _OMLX_SESSION_DIR=
  fi
  [ "$_omlx_stop_failed" -eq 0 ] && [ "${_OMLX_TELEMETRY_FAILED:-0}" = 0 ]
}
