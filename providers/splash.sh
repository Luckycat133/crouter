#!/bin/sh
# Splash's native Anthropic Messages API; no protocol or inference adapter.
PROVIDER_NAME="splash"
PROVIDER_DESC="Local Splash: official Inkling 2 Mini, Inkling Unbound v3 GGUF, HauhauCS Qwen3.6 and Qwen3.8 MLX"
_splash_inkling_port=${SPLASH_INKLING_PORT:-11570}
_splash_qwen36_port=${SPLASH_QWEN36_PORT:-11571}
_splash_qwen38_port=${SPLASH_QWEN38_PORT:-11572}
_splash_qwen38_huihui_port=${SPLASH_QWEN38_HUIHUI_PORT:-11573}
_splash_inkling_unbound_port=${SPLASH_INKLING_UNBOUND_PORT:-11574}
_splash_validate_port() {
  case $1 in ''|0*|*[!0-9]*|??????*) die 'Splash ports must be integers from 1 to 65535' ;; esac
  [ "$1" -gt 0 ] && [ "$1" -le 65535 ] || die 'Splash ports must be integers from 1 to 65535'
}
_splash_seen_ports=" "
for _splash_port in "$_splash_inkling_port" "$_splash_qwen36_port" "$_splash_qwen38_port" "$_splash_qwen38_huihui_port" "$_splash_inkling_unbound_port"; do
  _splash_validate_port "$_splash_port"
  case $_splash_seen_ports in *" $_splash_port "*) die 'Splash model ports must be distinct' ;; esac
  _splash_seen_ports="$_splash_seen_ports$_splash_port "
done
BASE_URL="http://127.0.0.1:$_splash_inkling_port"
MODEL="inkling-2-mini"
CONTEXT_TOKENS="1010000"
MODEL_CONTEXT_OVERRIDES="inkling-2-mini=1010000 hauhau/qwen3.6-35b-a3b=262144 splash/qwen3.8-27b=262144 splash-huihui/qwen3.8-27b=262144 inkling-2-mini-unbound-v3=1010000"
MODEL_SELF_ROUTE_MODELS="*"
MODEL_ALIASES="inkling-2-mini hauhau/qwen3.6-35b-a3b splash/qwen3.8-27b splash-huihui/qwen3.8-27b inkling-2-mini-unbound-v3"
MODEL_ID_ALIASES="inkling=inkling-2-mini qwen3.6=hauhau/qwen3.6-35b-a3b qwen3.6-hauhau=hauhau/qwen3.6-35b-a3b local/inkling2-mini-nvfp4=inkling-2-mini local/qwen36-vision=hauhau/qwen3.6-35b-a3b qwen3.8=splash/qwen3.8-27b qwen3.8-original=splash/qwen3.8-27b qwen3.8-huihui=splash-huihui/qwen3.8-27b qwen3.8-abliterated=splash-huihui/qwen3.8-27b local/qwen38-eigenlabs-4bit=splash/qwen3.8-27b local/Qwen3.8-27B-Huihui-4bit=splash-huihui/qwen3.8-27b inkling-unbound=inkling-2-mini-unbound-v3 inkling-unbound-v3=inkling-2-mini-unbound-v3 local/inkling-unbound-gguf=inkling-2-mini-unbound-v3"
MODEL_ENDPOINT_OVERRIDES="inkling-2-mini=http://127.0.0.1:$_splash_inkling_port hauhau/qwen3.6-35b-a3b=http://127.0.0.1:$_splash_qwen36_port splash/qwen3.8-27b=http://127.0.0.1:$_splash_qwen38_port splash-huihui/qwen3.8-27b=http://127.0.0.1:$_splash_qwen38_huihui_port inkling-2-mini-unbound-v3=http://127.0.0.1:$_splash_inkling_unbound_port"
MODELS_DISCOVERY="static"
AUTH_MODE="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=splash
ANTHROPIC_API_KEY=
CLAUDE_CODE_AUTO_MODE_SERVER=0
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"
. "$ROOT_DIR/lib/splash-runtime.sh"
MODEL_SETUP=splash_model_plan
PRE_START='splash_start'
POST_STOP='splash_stop'
HEALTH_CHECK_URL="$BASE_URL/ready"
