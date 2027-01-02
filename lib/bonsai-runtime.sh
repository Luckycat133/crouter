#!/bin/sh
# Bonsai's native launcher owns sampling, cache, batching and speculative defaults.
. "${LIB_DIR:-${ROOT_DIR:-.}/lib}/legacy-runtime.sh"

bonsai_model_plan() {
  [ "$1" = "$MODEL" ] || die "Unsupported Bonsai model '$1'. Available model: $MODEL."
  _bonsai_selected_model=$1
  _bonsai_upstream_port=8081
  _bonsai_adapter_port=11439
  _bonsai_demo_dir=${BONSAI_DEMO_DIR:-$ROOT_DIR/../Bonsai-demo}
  MODEL_SERVICE=mlx-anthropic-adapter
}

bonsai_start() {
  legacy_runtime_start bonsai "$_bonsai_demo_dir" "$_bonsai_selected_model" 262144 "$_bonsai_upstream_port" "$_bonsai_adapter_port" 180 Bonsai
}

bonsai_stop() { legacy_runtime_stop; }
