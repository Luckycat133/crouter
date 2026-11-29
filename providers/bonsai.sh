#!/bin/sh
# Provider: native Bonsai 2.5 exposed to Claude Code.
PROVIDER_NAME="bonsai"
PROVIDER_DESC="Local Bonsai profiles with configurable MLX / GGUF backends"

BASE_URL="http://127.0.0.1:11439"
MODEL="ternary-bonsai-2.5-27b"
CONTEXT_TOKENS="262144"
# Claude Code's supported ceiling for an unrecognized model ID, not a model cap.
CLIENT_OUTPUT_TOKENS="128000"
MODEL_OPUS="$MODEL"
MODEL_SONNET="$MODEL"
MODEL_HAIKU="$MODEL"
MODEL_SUBAGENT="$MODEL"
MODEL_ID_ALIASES="bonsai=$MODEL"
MODEL_BLOCKED_IDS="ternary-bonsai-2-27b ternary-bonsai-2-27b:latest"
MODEL_BLOCKED_MESSAGE="Bonsai 2 27B has been removed. Use crouter bonsai for Bonsai 2.5 27B."
EFFORT="max"

AUTH_MODE="none"
EXTRA_ENV="ANTHROPIC_AUTH_TOKEN=bonsai
ANTHROPIC_API_KEY=
API_TIMEOUT_MS=1800000
CLAUDE_STREAM_IDLE_TIMEOUT_MS=1800000
CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=1800000"

# Planning is side-effect-free; startup owns service checks and processes.
. "$ROOT_DIR/lib/bonsai-runtime.sh"
MODEL_SETUP=bonsai_model_plan
PRE_START='bonsai_start'
POST_STOP='bonsai_stop'
HEALTH_CHECK_URL="$BASE_URL/health"
