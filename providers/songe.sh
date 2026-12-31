#!/bin/sh
# Songe is an OpenAI-compatible learning proxy, not an Anthropic endpoint.
PROVIDER_NAME="songe"
PROVIDER_DESC="Local Songe learning proxy with model-native defaults"
BASE_URL="http://127.0.0.1:7614"
MODEL="${SONGE_MODEL:-hauhau/qwen3.6-35b-a3b}"
MODEL_OPUS="$MODEL"
MODEL_SONNET="$MODEL"
MODEL_HAIKU="$MODEL"
MODEL_SUBAGENT="$MODEL"
MODEL_ID_ALIASES="${SONGE_UPSTREAM_MODEL:+$SONGE_UPSTREAM_MODEL=$MODEL}"
MODEL_SELF_ROUTE_MODELS="*"
MODEL_CONTEXT_OVERRIDES="hauhau/qwen3.6-35b-a3b=262144"
AUTH_MODE="none"
# Even a read-only model catalog must remain on the configured loopback
# origin. Invalid endpoints retain static declaration metadata only.
. "$ROOT_DIR/lib/splash-runtime.sh"
. "$ROOT_DIR/lib/songe-runtime.sh"
if songe_origin_plan; then
  MODELS_DISCOVERY="remote"
  MODELS_API_URL="$_songe_url/v1/models"
else
  MODELS_DISCOVERY="static"
  MODELS_API_URL=
fi
MODELS_API_AUTH="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=songe
ANTHROPIC_API_KEY=
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"
MODEL_SETUP=songe_model_plan
PRE_START=songe_start
POST_STOP=songe_stop
