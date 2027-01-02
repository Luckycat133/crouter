#!/bin/sh
# Lifecycle for the configured Inkling Unbound runtime; no inference tuning here.
. "${LIB_DIR:-${ROOT_DIR:-.}/lib}/legacy-runtime.sh"
llama_cpp_model_plan() {
  case $1 in
    inkling-2-mini-unbound-v3) ;;
    *) die 'llama-cpp currently supports inkling-2-mini-unbound-v3; run: crouter llama-cpp' ;;
  esac
  case $CONTEXT_TOKENS in
    524288|1048576) ;;
    *) die 'INKLING_UNBOUND_CONTEXT_TOKENS must be 524288 or 1048576' ;;
  esac
  _llama_cpp_expected_context=$CONTEXT_TOKENS
  _llama_cpp_selected_model=$1
  _llama_cpp_runtime_dir=${INKLING_UNBOUND_RUNTIME_DIR:-$HOME/.local/share/local-llm/inkling-unbound-llama}
  MODEL_SERVICE=inkling-unbound-llama-cpp
  BASE_URL=http://127.0.0.1:11441
  HEALTH_CHECK_URL=$BASE_URL/health
}

llama_cpp_start() {
  legacy_runtime_start llama-cpp "$_llama_cpp_runtime_dir" "$_llama_cpp_selected_model" "$_llama_cpp_expected_context" 8085 11441 300 llama.cpp
}

llama_cpp_stop() { legacy_runtime_stop; }
