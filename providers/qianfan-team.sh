#!/bin/sh
# Catalog/config review: 2026-12-11. See docs/provider-refresh-2026-12-11.md.
# https://cloud.baidu.com/doc/qianfan/s/ymq8wwch2
# Credentials are explicitly assigned to billing surfaces; never infer a plan key.
PROVIDER_NAME='qianfan-team'
PROVIDER_DESC='Baidu Qianfan team Token Plan'
BASE_URL='https://qianfan.baidubce.com/anthropic/tokenplan/team'
MODEL='deepseek-v4.1-flash-1017'
CONTEXT_TOKENS='262144'
MODEL_OPUS='deepseek-v4.1-flash-1017'
MODEL_SONNET='deepseek-v4.1-flash-1017'
MODEL_HAIKU='deepseek-v4.1-flash-1017'
MODEL_SUBAGENT='deepseek-v4.1-flash-1017'
MODEL_ALIASES='deepseek-v4.1-flash-1017 ernie-5.5-flash-preview ernie-light-dt-1.0 glm-5.3 glm-5.3-flash deepseek-v4-pro-0813'
EFFORT='high'
AUTH_MODE='surfaces'
PLAN_URL='https://qianfan.baidubce.com/anthropic/tokenplan/team'
PLAN_AUTH_TYPE='bearer'
PLAN_KEY_ENV='QIANFAN_TEAM_TOKEN_PLAN_KEY'
PLAN_KEYS='qianfan-team-token-plan'
PLAN_MODEL='deepseek-v4.1-flash-1017'
PLAN_MODEL_OPUS='deepseek-v4.1-flash-1017'
PLAN_MODEL_SONNET='deepseek-v4.1-flash-1017'
PLAN_MODEL_HAIKU='deepseek-v4.1-flash-1017'
PLAN_MODEL_SUBAGENT='deepseek-v4.1-flash-1017'
ASSET_PROFILE='empty'
ASSET_PLUGIN_DIRS="$ROOT_DIR/assets/plugins/qianfan-cli"
EXTRA_ENV='API_TIMEOUT_MS=600000
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1'
PRE_START=''
POST_STOP=''
HEALTH_CHECK_URL=''
MODELS_DISCOVERY='static'
PLAN_MODELS='deepseek-v4.1-flash-1017 ernie-5.5-flash-preview ernie-light-dt-1.0 glm-5.3 glm-5.3-flash deepseek-v4-pro-0813'
