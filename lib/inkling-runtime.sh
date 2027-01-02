#!/bin/sh
# The native Inkling launcher owns sampling, cache and speculative defaults.
. "${LIB_DIR:-${ROOT_DIR:-.}/lib}/legacy-runtime.sh"

inkling_model_plan() {
  case $1 in
    inkling-2-mini|inkling-2-mini:latest) ;;
    *) die 'mlx-vlm currently supports Inkling 2 Mini; run: crouter mlx-vlm --model inkling-2-mini:latest' ;;
  esac
  _inkling_selected_model=$1
  _inkling_runtime_dir=${INKLING_MLX_RUNTIME_DIR:-$HOME/.local/share/local-llm/inkling-mlx-vlm}
  MODEL_SERVICE=inkling-mlx-vlm
  BASE_URL=http://127.0.0.1:11440
  HEALTH_CHECK_URL=$BASE_URL/health
}

inkling_start() {
  legacy_runtime_start mlx-vlm "$_inkling_runtime_dir" "$_inkling_selected_model" 1048576 8082 11440 180 Inkling
}

inkling_stop() { legacy_runtime_stop; }
