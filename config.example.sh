#!/bin/sh
# crouter local configuration.
#
# Copy this file to config.sh and adjust. config.sh is gitignored and must
# never contain API keys - keys belong in Keychain / env vars / a command
# (see AUTH_MODE in providers/*.sh).
#
# This file is sourced by bin/crouter after ROOT_DIR is set, so you
# may reference $ROOT_DIR and $HOME.

# Disable providers locally by exact name, separated by spaces. Default: empty.
# Hides list/catalog entries and rejects new sessions; preserves model files,
# tuned parameters and existing sessions. Remove a name to enable it again.
#CROUTER_DISABLED_PROVIDERS='ollama'

# Path to the Claude Code binary. Default: `command -v claude`.
#CLAUDE_BIN="$HOME/.local/bin/claude"

# Where runtime logs are written. Default: $ROOT_DIR/logs
#LOG_DIR="$ROOT_DIR/logs"

# Antigravity proxy checkout and listen port.
# Default port: 18080. Directory: optional nested checkout, otherwise
# ${XDG_DATA_HOME:-$HOME/.local/share}/crouter/antigravity-claude-proxy.
#ANTIGRAVITY_PROXY_DIR="$ROOT_DIR/antigravity-claude-proxy"
#ANTIGRAVITY_PORT=18080

# The default qwen3.8-27b profile expects an OpenAI-compatible MLX server.
# Existing default: 10.211.55.2:18080. Override both values for your machine;
# a locally running MLX server can use 127.0.0.1. Other selected Ollama models
# use Ollama at 127.0.0.1:11434 and do not need these settings.
#MLX_UPSTREAM_HOST=127.0.0.1
#MLX_UPSTREAM_PORT=18080

# Optional Qwen3.8 Vibe reference-price aliases. Default: 0 (off).
# Create the native Ollama aliases documented in README before enabling.
#OLLAMA_QWEN38_PRICING_ALIASES=1

# Independent mlx-vlm provider: native launcher/model link and shared env.
# Default model: inkling-2-mini:latest; see README.
#INKLING_MLX_RUNTIME_DIR="$HOME/.local/share/local-llm/inkling-mlx-vlm"
# Independent llama-cpp provider: configured Inkling Unbound v3 GGUF runtime.
# Native wrapper owns inference defaults; crouter does not set KV/cache/drafting.
#INKLING_UNBOUND_RUNTIME_DIR="$HOME/.local/share/local-llm/inkling-unbound-llama"
# Match the native launcher's declared context. Default: 524288 (512K).
#INKLING_UNBOUND_CONTEXT_TOKENS=1048576

# Provider-owned MCPs and skills are activated only for the current crouter
# session; crouter never edits ~/.claude.json or globally installs a plugin.
# Disable all managed assets with 0. Default: 1.
#CROUTER_PROVIDER_ASSETS=1

# Ignore user/project MCP definitions while a provider profile is active. This
# prevents duplicate tool names and credentials crossing between Token Plans;
# `crouter all` uses a strict empty profile because it cannot hot-swap plugins.
# Set to 0 to merge the provider profile with existing MCP configuration.
# A caller-provided --mcp-config overrides the managed file; an explicit
# --strict-mcp-config alone keeps that file.
#CROUTER_STRICT_PROVIDER_MCP=1

# Tencent's WebSearch MCP URL contains a console-issued identifier and cannot
# be inferred. Copy the full official URL shown by Tencent Cloud when needed.
#TENCENT_MCP_URL="https://mcp-api.tencent-cloud.com/sse/REPLACE_ME"

# Qiniu generates one HTTP-Streamable URL per configured MCP service. Put one
# or more full official URLs here, separated by spaces or newlines.
#QINIU_MCP_URLS="https://api.qnaigc.com/v1/mcp/http-streamable/REPLACE_ME"

# Alibaba recommends a workspace-specific pay-as-you-go Anthropic prefix. The
# supported legacy domain is used when this is unset.
#DASHSCOPE_API_URL="https://WORKSPACE_ID.cn-beijing.maas.aliyuncs.com/apps/anthropic"

# Unified gateway port. Native Bedrock/Vertex routes and provider MCP/skills are
# intentionally excluded from `crouter all`; use a direct provider session for
# those features. Default: 18799.
#CROUTER_GATEWAY_PORT=18799

# After a candidate returns 401/402/403/429 or cannot connect, direct and
# unified proxies avoid it for at least this many milliseconds. A longer
# upstream Retry-After value wins. Default: 300000 (five minutes).
#CROUTER_CANDIDATE_COOLDOWN_MS=300000

# Bypass permissions mode. When 1, every `crouter <provider>` launch injects
# `--dangerously-skip-permissions` so Claude Code skips all permission prompts.
# Default: 0 (off). Set to 1 to enable by default. SECURITY: grants Claude Code
# unrestricted command execution for the session; only on trusted projects.
#BYPASS_PERMISSIONS=0

# Splash native Messages provider: local checkpoints and matching DFlash2 drafts.
# Server sampling, memory/context planning, cache and drafting remain native defaults.
#SPLASH_INKLING_MODEL_DIR='/path/to/Inkling-2-Mini'
#SPLASH_INKLING_DRAFT_DIR='/path/to/Inkling-2-Mini-DFlash2'
#SPLASH_INKLING_UNBOUND_MODEL_FILE='/path/to/Inkling-2-Mini-Unbound-v3-Q4_K_M.gguf'
#SPLASH_INKLING_UNBOUND_MMPROJ_FILE='/path/to/mmproj.gguf'
#SPLASH_INKLING_UNBOUND_DRAFT_DIR='/path/to/Inkling-2-Mini-DFlash2'
#SPLASH_QWEN36_MODEL_DIR='/path/to/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX'
#SPLASH_QWEN36_DRAFT_DIR='/path/to/Qwen3.6-35B-A3B-DFlash2'
#SPLASH_QWEN38_MODEL_DIR='/path/to/Qwen3.8-27B-EigenLabs-4bit-mtp'
#SPLASH_QWEN38_DRAFT_DIR='/path/to/Qwen3.8-27B-DFlash2'
#SPLASH_QWEN38_HUIHUI_MODEL_DIR='/path/to/Qwen3.8-27B-Huihui-Abliterated-MLX-4bit/4bit'
#SPLASH_QWEN38_HUIHUI_DRAFT_DIR='/path/to/Qwen3.8-27B-DFlash2'
# Optional executable override and distinct loopback ports.
#SPLASH_BIN='/path/to/splash'
#SPLASH_INKLING_PORT=11570
#SPLASH_INKLING_UNBOUND_PORT=11574
#SPLASH_QWEN36_PORT=11571
#SPLASH_QWEN38_PORT=11572
#SPLASH_QWEN38_HUIHUI_PORT=11573

# oMLX native Anthropic Messages API server (default: http://127.0.0.1:8000).
# Reuses an already-running persistent external oMLX server; when stopped, auto-launches a
# session-owned child from OMLX_START_CMD or OMLX_PLIST (default:
# ~/Library/LaunchAgents/local.omlx.serve.plist) unless OMLX_AUTO_START=0.
# A session-owned engine is private to that session. Start a persistent
# external service for concurrent sessions or the unified gateway.
#OMLX_URL='http://127.0.0.1:8000'
#OMLX_MODEL='DeepSeek-V4.1-Flash-1214'
#OMLX_START_TIMEOUT_S=180
#OMLX_AUTO_START=1
#OMLX_PLIST="$HOME/Library/LaunchAgents/local.omlx.serve.plist"
#OMLX_START_CMD=''
# Record per-request oMLX speed + passwordless Apple Silicon power metrics
# into ${XDG_STATE_HOME:-$HOME/.local/state}/crouter/omlx-metrics/ (default: 1).
#OMLX_METRICS=1
#OMLX_METRICS_NO_HARDWARE=1  # log-only, no hardware probing
#OMLX_METRICS_DIR="$HOME/.local/state/crouter/omlx-metrics"
