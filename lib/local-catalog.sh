#!/bin/sh
# Metadata only: never inspect credentials, resolve model assets or start hooks.
local_catalog_export() (
  [ -n "$NODE_BIN" ] || die 'Local model catalog requires Node.js'
  set -f
  for _lc_provider in splash llama-cpp mlx-vlm bonsai ollama; do
    (
      load_provider "$_lc_provider"
      LC_PROVIDER=$PROVIDER_NAME LC_DEFAULT=$MODEL \
      LC_MODELS="$MODEL $MODEL_OPUS $MODEL_SONNET $MODEL_HAIKU $MODEL_SUBAGENT $MODEL_ALIASES" \
      LC_ALIASES=$MODEL_ID_ALIASES LC_BLOCKED=$MODEL_BLOCKED_IDS \
      LC_CONTEXT=$CONTEXT_TOKENS LC_OUTPUT=$MAX_OUTPUT_TOKENS \
      LC_CONTEXTS=$MODEL_CONTEXT_OVERRIDES LC_EFFORTS=$MODEL_EFFORT_OVERRIDES \
      "$NODE_BIN" "$LIB_DIR/local-catalog.js" declaration || exit 1
    ) || exit 1
  done | "$NODE_BIN" "$LIB_DIR/local-catalog.js" combine "$VERSION"
)
