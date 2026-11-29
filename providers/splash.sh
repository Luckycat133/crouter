#!/bin/sh
# Splash's native Anthropic Messages API; no protocol or inference adapter.
PROVIDER_NAME="splash"
PROVIDER_DESC="Local Splash: official Inkling 2 Mini and HauhauCS Qwen3.6"
_splash_inkling_port=${SPLASH_INKLING_PORT:-11570}
_splash_qwen36_port=${SPLASH_QWEN36_PORT:-11571}
_splash_validate_port() {
  case $1 in ''|*[!0-9]*|??????*) die 'Splash ports must be integers from 1 to 65535' ;; esac
  [ "$1" -gt 0 ] && [ "$1" -le 65535 ] || die 'Splash ports must be integers from 1 to 65535'
}
_splash_validate_port "$_splash_inkling_port"
_splash_validate_port "$_splash_qwen36_port"
[ "$_splash_inkling_port" -ne "$_splash_qwen36_port" ] || die 'Splash model ports must be distinct'
BASE_URL="http://127.0.0.1:$_splash_inkling_port"
MODEL="local/inkling2-mini-nvfp4"
CONTEXT_TOKENS="1010000"
MODEL_CONTEXT_OVERRIDES="local/inkling2-mini-nvfp4=1010000 local/qwen36-vision=262144"
MODEL_SELF_ROUTE_MODELS="*"
MODEL_ALIASES="local/inkling2-mini-nvfp4 local/qwen36-vision"
MODEL_ID_ALIASES="inkling=local/inkling2-mini-nvfp4 inkling-2-mini=local/inkling2-mini-nvfp4 qwen3.6=local/qwen36-vision qwen3.6-hauhau=local/qwen36-vision"
MODEL_ENDPOINT_OVERRIDES="local/inkling2-mini-nvfp4=http://127.0.0.1:$_splash_inkling_port local/qwen36-vision=http://127.0.0.1:$_splash_qwen36_port"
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
