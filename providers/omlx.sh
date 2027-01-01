#!/bin/sh
# oMLX exposes a native Anthropic Messages API (/v1/messages); no OpenAI adapter is needed.
PROVIDER_NAME="omlx"
PROVIDER_DESC="Local oMLX native Anthropic Messages API server"
. "$ROOT_DIR/lib/omlx-runtime.sh"
BASE_URL=$(omlx_origin "${OMLX_URL:-http://127.0.0.1:8000}") || die 'OMLX_URL must be a credential-free HTTP 127.0.0.1 origin with an explicit port'
MODEL="${OMLX_MODEL:-DeepSeek-V4.1-Flash-1214}"
MODEL_OPUS="$MODEL"
MODEL_SONNET="$MODEL"
MODEL_HAIKU="$MODEL"
MODEL_SUBAGENT="$MODEL"
MODEL_SELF_ROUTE_MODELS="*"
MODEL_ALIASES="DeepSeek-V4.1-Flash-1214"
MODEL_ID_ALIASES="deepseek-v4.1-flash=DeepSeek-V4.1-Flash-1214 deepseek-v41=DeepSeek-V4.1-Flash-1214 dsv41=DeepSeek-V4.1-Flash-1214"
MODEL_CONTEXT_OVERRIDES="DeepSeek-V4.1-Flash-1214=1048576"
AUTH_MODE="none"
MODELS_DISCOVERY="remote"
MODELS_API_URL="${BASE_URL}/v1/models"
MODELS_API_AUTH="none"
MODELS_API_SURFACE="public"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=omlx
ANTHROPIC_API_KEY=
CLAUDE_CODE_AUTO_MODE_SERVER=0
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"
MODEL_SETUP=omlx_model_plan
PRE_START=omlx_start
POST_STOP=omlx_stop
HEALTH_CHECK_URL="${BASE_URL}/health"
