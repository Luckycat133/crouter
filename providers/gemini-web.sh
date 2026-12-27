#!/bin/sh
# Provider: Gemini Web models (sticky session reuse + multimodal) via local gateway.
. "$ROOT_DIR/lib/gemini-web-common.sh"

PROVIDER_NAME="gemini-web"
PROVIDER_DESC="Gemini Web models via local sticky-session HTTP gateway"

BASE_URL=$(gemini_web_base_url)
MODEL="gemini-4-neon"
CONTEXT_TOKENS="1048576"
CLIENT_OUTPUT_TOKENS="128000"

MODEL_OPUS="gemini-4-carbon"
MODEL_SONNET="gemini-4-neon"
MODEL_HAIKU="gemini-4-helium"
MODEL_SUBAGENT="gemini-4-helium"

MODEL_ALIASES="gemini-4-helium gemini-4-neon gemini-4-carbon gemini-4-auto"
MODEL_ID_ALIASES='helium=gemini-4-helium hydrogen=gemini-4-helium gemini-4-hydrogen=gemini-4-helium neon=gemini-4-neon carbon=gemini-4-carbon argon=gemini-4-carbon gemini-4-argon=gemini-4-carbon auto=gemini-4-auto'

MODELS_DISCOVERY="remote"
MODELS_API_URL="${BASE_URL%/}/v1/models"
MODELS_API_AUTH="none"
MODELS_API_SURFACE="public"

EFFORT="medium"
AUTH_MODE="none"
_gemini_web_auth_token=${GEMINI_GATEWAY_API_KEY:-gemini-web}
case $_gemini_web_auth_token in
  *" "*|*"	"*|*"
"*) _gemini_web_auth_token=gemini-web ;;
esac
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=${_gemini_web_auth_token}
ANTHROPIC_API_KEY=
CLAUDE_CODE_AUTO_MODE_SERVER=0
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"

PRE_START="gemini_web_ensure_gateway"
POST_STOP="gemini_web_stop_gateway"
HEALTH_CHECK_URL="$BASE_URL/health"
