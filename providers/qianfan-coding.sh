#!/bin/sh
# Catalog/config review: 2026-12-11. See docs/provider-refresh-2026-12-11.md.
# https://cloud.baidu.com/doc/qianfan/s/imlg0beiu
# Credentials are explicitly assigned to billing surfaces; never infer a plan key.
PROVIDER_NAME='qianfan-coding'
PROVIDER_DESC='Baidu Qianfan legacy Coding Plan (existing subscriptions)'
BASE_URL='https://qianfan.baidubce.com/anthropic/coding'
MODEL='qianfan-code-latest'
CONTEXT_TOKENS='262144'
MODEL_OPUS='qianfan-code-latest'
MODEL_SONNET='qianfan-code-latest'
MODEL_HAIKU='qianfan-code-latest'
MODEL_SUBAGENT='qianfan-code-latest'
MODEL_ALIASES='deepseek-v4-pro glm-5.1'
EFFORT='high'
AUTH_MODE='surfaces'
PLAN_URL='https://qianfan.baidubce.com/anthropic/coding'
PLAN_AUTH_TYPE='bearer'
PLAN_KEY_ENV='QIANFAN_CODING_PLAN_KEY'
PLAN_KEYS='qianfan-coding-plan'
PLAN_MODEL='qianfan-code-latest'
PLAN_MODEL_OPUS='qianfan-code-latest'
PLAN_MODEL_SONNET='qianfan-code-latest'
PLAN_MODEL_HAIKU='qianfan-code-latest'
PLAN_MODEL_SUBAGENT='qianfan-code-latest'
ASSET_PROFILE='empty'
ASSET_PLUGIN_DIRS="$ROOT_DIR/assets/plugins/qianfan-cli"
EXTRA_ENV='API_TIMEOUT_MS=600000
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1'
PRE_START=''
POST_STOP=''
HEALTH_CHECK_URL=''
MODELS_DISCOVERY='static'
PLAN_MODELS='qianfan-code-latest deepseek-v4-pro glm-5.1'
