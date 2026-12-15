#!/bin/sh
# Provider: installed Ollama models exposed to Claude Code through the local heartbeat proxy.
PROVIDER_NAME="ollama"
PROVIDER_DESC="Installed Ollama models"

BASE_URL="http://127.0.0.1:11435"
MODEL="qwen4-35b-a3b-abliterated"
CONTEXT_TOKENS="1048576"
MODEL_CONTEXT_OVERRIDES="qwen4-35b-a3b-abliterated=1048576 qwen4-35b-a3b=1048576 inkling-2-mini=1048576 inkling-2-mini-unbound-v3=1048576"
MODEL_SELF_ROUTE_MODELS="qwen4-35b-a3b-abliterated qwen4-35b-a3b inkling-2-mini inkling-2-mini-unbound-v3"
MODEL_ALIASES="qwen4-35b-a3b-abliterated qwen4-35b-a3b inkling-2-mini inkling-2-mini-unbound-v3"
MODEL_ID_ALIASES="qwen4-uncensored=qwen4-35b-a3b-abliterated qwen4-uncensored:35b-a3b-mlx=qwen4-35b-a3b-abliterated qwen4-uncensored:35b-a3b-mlx:latest=qwen4-35b-a3b-abliterated qwen4-35b-a3b-abliterated:latest=qwen4-35b-a3b-abliterated qwen4=qwen4-35b-a3b qwen4:35b-a3b-mlx=qwen4-35b-a3b qwen4:35b-a3b-mlx:latest=qwen4-35b-a3b qwen4-35b-a3b:latest=qwen4-35b-a3b inkling-2-mini:latest=inkling-2-mini inkling-unbound=inkling-2-mini-unbound-v3 inkling-2-mini-unbound-v3:latest=inkling-2-mini-unbound-v3"
EFFORT="xhigh"

AUTH_MODE="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=ollama
ANTHROPIC_API_KEY=
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"

MODEL_SETUP=ollama_model_plan
ollama_model_plan() {
  _ollama_effort_cap=
  CLIENT_OUTPUT_TOKENS=
  MODEL_SERVICE=ollama-heartbeat
  BASE_URL=http://127.0.0.1:11435
  EFFORT=
  case $1 in
    qwen4-35b-a3b-abliterated|qwen4-35b-a3b)
      EFFORT=xhigh
      CLIENT_OUTPUT_TOKENS=128000 ;;
    inkling-2-mini|inkling-2-mini-unbound-v3)
      EFFORT=max
      CLIENT_OUTPUT_TOKENS=128000 ;;
  esac
  HEALTH_CHECK_URL=$BASE_URL/health
}

PRE_START='
_OLLAMA_HEARTBEAT_PROXY_PID=
_local_selected_model=${_main_model:-$MODEL}
curl -fsS --max-time 3 http://127.0.0.1:11434 >/dev/null 2>&1 || die "Ollama not reachable at http://127.0.0.1:11434 — start it (ollama serve) and pull the selected model first"
_ollama_system_order_models=""
case $_local_selected_model in
  qwen4-35b-a3b-abliterated|qwen4-35b-a3b)
    _ollama_template_info=$(curl -fsS --max-time 3 http://127.0.0.1:11434/api/show \
      -H "Content-Type: application/json" \
      -d "{\"model\":\"$_local_selected_model\"}") || die "Cannot inspect selected Ollama model template"
    _ollama_template_mode=$(printf "%s" "$_ollama_template_info" | node -e '\''
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => input += chunk);
      process.stdin.on("end", () => {
        try {
          const parsed = JSON.parse(input);
          const template = parsed.template;
          if (typeof template !== "string") process.exit(1);
          const preserve = parsed.renderer === "qwen4" || template.startsWith("{#CROUTER_QWEN_SYSTEM_ORDER_V1 ");
          process.stdout.write(preserve ? "preserve" : "fold");
        } catch { process.exit(1); }
      });
    '\'') || die "Invalid Ollama model template response"
    if [ "$_ollama_template_mode" = preserve ]; then
      _ollama_system_order_models=$_local_selected_model
    fi
    ;;
esac
_ollama_health=$(curl -fsS --max-time 1 "$HEALTH_CHECK_URL" 2>/dev/null || true)
if printf "%s\n" "$_ollama_health" | grep -q crouter-ollama-heartbeat; then
  if [ -n "$_ollama_system_order_models" ]; then
    printf "%s\n" "$_ollama_health" | grep -Fq "\"system_order_models\":\"$_ollama_system_order_models\"" || \
      die "Ollama relay predates the selected model template; restart the relay after its current task finishes"
  elif printf "%s\n" "$_ollama_health" | grep -Eq "\"system_order_models\":\"[^\"]+\""; then
    die "Ollama relay uses another model template profile; restart it after its current task finishes"
  fi
  printf "%s\n" "$_ollama_health" | grep -Fq "\"effort_cap\":\"$_ollama_effort_cap\"" || \
    die "Ollama relay uses another model effort profile; wait for its current task to finish, then restart the relay"
fi
if ! printf "%s\n" "$_ollama_health" | grep -q crouter-ollama-heartbeat; then
  OLLAMA_SYSTEM_ORDER_MODELS=$_ollama_system_order_models OLLAMA_EFFORT_MAX=$_ollama_effort_cap OLLAMA_HEARTBEAT_INTERVAL_MS=60000 nohup node "$ROOT_DIR/lib/ollama-heartbeat-proxy.mjs" >>/tmp/crouter-ollama-heartbeat-proxy.log 2>&1 &
  _OLLAMA_HEARTBEAT_PROXY_PID=$!
  for _ollama_proxy_try in 1 2 3 4 5 6 7 8 9 10; do
    curl -fsS --max-time 1 "$HEALTH_CHECK_URL" 2>/dev/null | grep -q crouter-ollama-heartbeat && break
    sleep 0.2
  done
fi
curl -fsS --max-time 1 "$HEALTH_CHECK_URL" 2>/dev/null | grep -q crouter-ollama-heartbeat || die "Ollama heartbeat proxy failed to start at $BASE_URL"
unset _local_selected_model _ollama_effort_cap _ollama_system_order_models _ollama_template_info _ollama_template_mode _ollama_health
'

POST_STOP='if [ -n "${_OLLAMA_HEARTBEAT_PROXY_PID:-}" ]; then kill "$_OLLAMA_HEARTBEAT_PROXY_PID" 2>/dev/null || true; wait "$_OLLAMA_HEARTBEAT_PROXY_PID" 2>/dev/null || true; _OLLAMA_HEARTBEAT_PROXY_PID=; fi'
HEALTH_CHECK_URL="http://127.0.0.1:11435/health"
