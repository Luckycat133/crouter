#!/bin/sh
# Provider: Claude models through the local Antigravity compatibility proxy.
. "$ROOT_DIR/lib/antigravity-common.sh"

PROVIDER_NAME="antigravity-claude"
PROVIDER_DESC="Claude models via the local Antigravity proxy"

BASE_URL=$(antigravity_base_url)
# Only the live account directory supplies selectable model variants.
MODELS_ACCOUNT_LIVE="1"
MODEL="claude-opus-5-5"
# Claude 5.5 account metadata reviewed 2026-11-28 reports a 1M window.
CONTEXT_TOKENS="1000000"

MODEL_OPUS="claude-opus-5-5"
MODEL_SONNET="claude-sonnet-5-5"
MODEL_HAIKU="claude-sonnet-5-5"
MODEL_SUBAGENT="claude-sonnet-5-5"

# Known compatibility IDs do not imply account access; menus require live IDs.
MODEL_ALIASES="claude-sonnet-5-5"
# Bare family IDs let Claude Code's effort select an account tier in the proxy.
MODEL_SELF_ROUTE_MODELS="*"
MODEL_CONTEXT_OVERRIDES="claude-opus-5-5=1000000 claude-sonnet-5-5=1000000"

EFFORT="medium"

AUTH_MODE="static"
AUTH_REFERENCE="local-antigravity-proxy"

EXTRA_ENV="CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=0"

PRE_START="antigravity_ensure_gateway"
POST_STOP="antigravity_stop_gateway"
HEALTH_CHECK_URL="$BASE_URL/health"
