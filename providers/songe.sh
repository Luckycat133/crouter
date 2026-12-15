#!/bin/sh
# Songe is an OpenAI-compatible learning proxy, not an Anthropic endpoint.
PROVIDER_NAME="songe"
PROVIDER_DESC="Local Songe learning proxy with model-native defaults"
BASE_URL="http://127.0.0.1:7614"
MODEL="${SONGE_MODEL:-qwen3.6-35b-a3b}"
MODEL_OPUS="$MODEL"
MODEL_SONNET="$MODEL"
MODEL_HAIKU="$MODEL"
MODEL_SUBAGENT="$MODEL"
MODEL_ID_ALIASES="${SONGE_UPSTREAM_MODEL:+$SONGE_UPSTREAM_MODEL=$MODEL}"
MODEL_SELF_ROUTE_MODELS="*"
MODEL_CONTEXT_OVERRIDES="qwen3.6-35b-a3b=262144 qwen3.8-27b=262144 inkling-2-mini=1010000 qwen4-35b-a3b=1048576"
AUTH_MODE="none"
MODELS_DISCOVERY="remote"
_songe_catalog_url=${SONGE_URL:-http://127.0.0.1:7613}
MODELS_API_URL="${_songe_catalog_url%/}/v1/models"
MODELS_API_AUTH="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=songe
ANTHROPIC_API_KEY=
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"
. "$ROOT_DIR/lib/splash-runtime.sh"
. "$ROOT_DIR/lib/songe-runtime.sh"
MODEL_SETUP=songe_model_plan
PRE_START=songe_start
POST_STOP=songe_stop
