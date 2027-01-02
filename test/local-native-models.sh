#!/bin/sh
# Offline provider contracts; never contact or start installed model runtimes.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
die() { fail "$*"; }
. "$ROOT_DIR/lib/provider.sh"
load_last_selected_model() { :; }
. "$ROOT_DIR/providers/ollama.sh"
for pair in qwen4-uncensored:35b-a3b-mlx=1048576 qwen4:35b-a3b-mlx=1048576 inkling-2-mini:latest=1048576 inkling-2-mini-unbound-v3=1048576; do
  id=${pair%=*}; CONTEXT_TOKENS=
  apply_model_context_override "$id"
  [ "$CONTEXT_TOKENS" = "${pair#*=}" ] || fail "$id context"
  apply_model_self_route "$id"
  for tier in "$MODEL_OPUS" "$MODEL_SONNET" "$MODEL_HAIKU" "$MODEL_SUBAGENT"; do
    [ "$tier" = "$id" ] || fail "$id self route"
  done
  case " $MODEL_ALIASES " in *" $id "*) : ;; *) fail "$id static catalog" ;; esac
done
[ "$(resolve_model_id qwen4-uncensored)" = qwen4-uncensored:35b-a3b-mlx ] || fail 'qwen4-uncensored alias'
[ "$(resolve_model_id qwen4)" = qwen4:35b-a3b-mlx ] || fail 'qwen4 alias'
[ "$(resolve_model_id inkling-unbound)" = inkling-2-mini-unbound-v3 ] || fail 'inkling-unbound alias'
for copy in inkling-2-mini-unbound-v3 qwen4-uncensored:35b-a3b-mlx qwen4:35b-a3b-mlx; do
  [ "$(resolve_model_id "$copy:latest")" = "$copy" ] || fail 'catalog latest tag was not normalized'
  [ "$(resolve_model_id "$copy:other")" = "$copy:other" ] || fail 'an unrelated tag was normalized'
done
. "$ROOT_DIR/providers/mlx-vlm.sh"
for id in inkling-2-mini inkling-2-mini:latest; do
  apply_model_context_override "$id"
  apply_model_self_route "$id"
  [ "$CONTEXT_TOKENS" = 1048576 ] || fail 'native MLX-VLM Inkling context'
  for tier in "$MODEL_OPUS" "$MODEL_SONNET" "$MODEL_HAIKU" "$MODEL_SUBAGENT"; do
    [ "$tier" = "$id" ] || fail 'native MLX-VLM Inkling self route'
  done
done
. "$ROOT_DIR/providers/bonsai.sh"
apply_model_context_override ternary-bonsai-2.5-27b
apply_model_self_route ternary-bonsai-2.5-27b
[ "$CONTEXT_TOKENS" = 262144 ] || fail 'Bonsai25 context'
[ "$MODEL_HAIKU" = ternary-bonsai-2.5-27b ] || fail 'Bonsai25 tier'
[ "$MODEL" = ternary-bonsai-2.5-27b ] || fail 'Bonsai25 static catalog default'
_bonsai_upstream_port=
bonsai_model_plan ternary-bonsai-2.5-27b
[ "$BASE_URL" = http://127.0.0.1:11439 ] || fail 'Bonsai25 planned adapter port'
[ "$_bonsai_upstream_port" = 8081 ] || fail 'Bonsai25 native port'
printf 'ok    local exact IDs, contexts, self tiers and Bonsai native plans\n'
# Exercise the same legacy runtime through its real current CLI and the
# production verification helper with private boundary transcripts. Old
# shell-function curl/lsof stubs no longer intercept the Node peer proof.
# Keep the existing symlink realpath, compatible reuse, incompatible refusal
# and owned-child startup/reap assertions in the shared startup fixture.
for state in compatible absent; do
  FIXTURE_NATIVE_BACKEND=mlx FIXTURE_MLX_SYMLINK=1 FIXTURE_WRAPPER_PRESENT=0 \
    FIXTURE_NATIVE_STATE="$state" FIXTURE_IDENTITY=valid FIXTURE_OWNER=current FIXTURE_ADAPTER_OWNER=spawned \
    "${TEST_SHELL:-sh}" "$ROOT_DIR/test/bonsai-cli-startup.sh" || fail "Bonsai MLX $state startup and owner-only cleanup"
done
FIXTURE_NATIVE_BACKEND=mlx FIXTURE_MLX_SYMLINK=1 FIXTURE_WRAPPER_PRESENT=0 \
  FIXTURE_NATIVE_STATE=compatible FIXTURE_IDENTITY=wrong-path FIXTURE_OWNER=current FIXTURE_ADAPTER_OWNER=spawned \
  "${TEST_SHELL:-sh}" "$ROOT_DIR/test/bonsai-cli-startup.sh" || fail 'wrong native model rejection'
printf 'ok    Bonsai native identity, compatible reuse, refusal, startup and owner-only cleanup\n'
