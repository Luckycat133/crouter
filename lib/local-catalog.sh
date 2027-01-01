#!/bin/sh
# Metadata only: never inspect credentials, resolve model assets or start hooks.
local_catalog_export() (
  [ -n "$NODE_BIN" ] || die 'Local model catalog requires Node.js'
  set -f
  _lc_profile_revision=
  for _lc_provider in splash llama-cpp mlx-vlm bonsai ollama songe omlx; do
    if provider_disabled "$_lc_provider"; then
      LC_PROVIDER=$_lc_provider LC_DISABLED=1 "$NODE_BIN" "$LIB_DIR/local-catalog.js" declaration || exit 1
      continue
    fi
    case $_lc_provider in
      mlx-vlm|llama-cpp|splash|bonsai)
        command -v local_models_revision >/dev/null 2>&1 || . "$LIB_DIR/local-models.sh"
        [ -n "$_lc_profile_revision" ] || _lc_profile_revision=$(local_models_revision) || die 'Invalid local model profile snapshot'
        ;;
    esac
    (
      _LOCAL_EXPECTED_REVISION=$_lc_profile_revision
      load_provider "$_lc_provider"
      LC_PROVIDER=$PROVIDER_NAME LC_DEFAULT=$MODEL \
      LC_MODELS="${_LOCAL_LEGACY_MODELS:-$MODEL $MODEL_OPUS $MODEL_SONNET $MODEL_HAIKU $MODEL_SUBAGENT $MODEL_ALIASES}" LC_PROFILE_REVISION="${_LOCAL_PROFILE_REVISION:-}" \
      LC_ALIASES=$MODEL_ID_ALIASES LC_BLOCKED=$MODEL_BLOCKED_IDS \
      LC_CONTEXT=$CONTEXT_TOKENS LC_OUTPUT=$MAX_OUTPUT_TOKENS \
      LC_CONTEXTS=$MODEL_CONTEXT_OVERRIDES LC_EFFORTS=$MODEL_EFFORT_OVERRIDES \
      LC_MODELS_URL=$MODELS_API_URL LC_UPSTREAM_MODEL=${SONGE_UPSTREAM_MODEL:-} \
      "$NODE_BIN" "$LIB_DIR/local-catalog.js" declaration || exit 1
    ) || exit 1
  done | "$NODE_BIN" "$LIB_DIR/local-catalog.js" combine "$VERSION"
)
