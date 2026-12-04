#!/bin/sh
# Provider: Gemini Web models (sticky session reuse + multimodal) via local gateway.
. "$ROOT_DIR/lib/gemini-web-common.sh"

PROVIDER_NAME="gemini-web"
PROVIDER_DESC="Gemini Web models via local sticky-session HTTP gateway"

BASE_URL=$(gemini_web_base_url)
MODEL="gemini-4-hydrogen"
CONTEXT_TOKENS="1048576"
CLIENT_OUTPUT_TOKENS="128000"

MODEL_OPUS="gemini-4-carbon"
MODEL_SONNET="gemini-4-neon"
MODEL_HAIKU="gemini-4-hydrogen"
MODEL_SUBAGENT="gemini-4-hydrogen"

MODEL_ALIASES="gemini-4-hydrogen gemini-4-neon gemini-4-carbon"
MODEL_SELF_ROUTE_MODELS="*"

MODELS_DISCOVERY="remote"
MODELS_API_URL="${BASE_URL%/}/v1/models"
MODELS_API_AUTH="none"
MODELS_API_SURFACE="public"

EFFORT="medium"
AUTH_MODE="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=gemini-web
ANTHROPIC_API_KEY=
CLAUDE_CODE_AUTO_MODE_SERVER=0
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"

PRE_START="gemini_web_ensure_gateway"
POST_STOP="gemini_web_stop_gateway"
HEALTH_CHECK_URL="$BASE_URL/health"
