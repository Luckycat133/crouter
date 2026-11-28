#!/bin/sh
# Exact model caps must not leak to IDs that merely share their prefix.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PROVIDERS_DIR="$ROOT_DIR/providers"
. "$ROOT_DIR/lib/provider.sh"
MODEL_CONTEXT_OVERRIDES='qwen3.8-27b=262144 foo:=8192'
fail=0
check() {
  CONTEXT_TOKENS=65536
  apply_model_context_override "$1"
  if [ "$CONTEXT_TOKENS" != "$2" ]; then
    printf 'FAIL  %s got context %s, expected %s\n' "$1" "$CONTEXT_TOKENS" "$2"
    fail=1
  fi
}
check qwen3.8-27b 262144
check qwen3.8-27b-suffix 65536
check qwen3.8-27b:custom 65536
check foo:tag 8192
check foo-other:tag 65536
check foo 65536

load_provider ollama
check qwen3.6-hauhau:35b-a3b-q4_k_p 262144
check qwen3.6-hauhau:35b-a3b-q4_k_p-custom 65536
check abliterated-dflash/qwen3.8-27b 262144
check abliterated-dflash/qwen3.8-27b-custom 65536
check dflash/qwen3.8-27b 262144
check dflash/qwen3.8-27b-custom 65536
check dflash/qwen3.8-27b:other 65536
check abliterated-dflash/qwen3.8-27b:other 65536
check "$(resolve_model_id inkling-2-mini-unbound-v3:latest)" 1048576
check inkling-2-mini-unbound-v3 1048576
check inkling-2-mini-unbound-v3:other 65536
load_provider mlx-vlm
check inkling-2-mini:latest 1048576
check inkling-2-mini 1048576
check inkling-2-mini-unbound:latest 65536

# Moonshot provider context override verification
load_provider moonshot
CONTEXT_TOKENS=262144
apply_model_context_override "k3[1m]"
if [ "$CONTEXT_TOKENS" != "1000000" ]; then
  printf 'FAIL  moonshot k3[1m] got context %s, expected 1000000\n' "$CONTEXT_TOKENS"
  fail=1
fi

[ "$fail" -eq 0 ] || exit 1
printf 'ok    exact model caps and explicit tag-family caps stay scoped\n'
