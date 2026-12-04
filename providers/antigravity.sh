#!/bin/sh
# Provider: Gemini models through the local Antigravity compatibility proxy.
. "$ROOT_DIR/lib/antigravity-common.sh"

PROVIDER_NAME="antigravity"
PROVIDER_DESC="Gemini models via the local Antigravity proxy"

BASE_URL=$(antigravity_base_url)
# Only the live account directory supplies selectable model variants.
MODELS_ACCOUNT_LIVE="1"
MODEL="gemini-4-hydrogen"
CONTEXT_TOKENS="1048576"

# Expose canonical Gemini 4 IDs; the local Antigravity proxy resolves effort.
MODEL_OPUS="gemini-4-carbon"
MODEL_SONNET="gemini-4-neon"
MODEL_HAIKU="gemini-4-hydrogen"
MODEL_SUBAGENT="gemini-4-hydrogen"

# Known IDs for explicit configuration, not proof of account availability.
# Browsing and unified menus use only the live local account directory; these
# compatibility seeds never fill missing models or thinking levels.
MODEL_ALIASES="gemini-4-hydrogen gemini-4-neon gemini-4-carbon"

# Unqualified Gemini family IDs pass through so Claude Code can select effort.
# Orchestrator is deliberately excluded: it is a multi-model agent mode, not
# an Anthropic Messages model that this proxy can faithfully provide.
# Exact live-account metadata reviewed 2026-11-28 reports 1,048,576 for Neon.
MODEL_CONTEXT_OVERRIDES="gemini-4-neon=1048576"
MODEL_SELF_ROUTE_MODELS="*"

# Claude Code sends the selected effort (default medium); the proxy resolves the tier.
EFFORT="medium"

AUTH_MODE="static"
AUTH_REFERENCE="local-antigravity-proxy"

EXTRA_ENV="CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=0"

PRE_START="antigravity_ensure_gateway"
POST_STOP="antigravity_stop_gateway"
HEALTH_CHECK_URL="$BASE_URL/health"
