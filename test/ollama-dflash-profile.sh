#!/bin/sh
# Offline contract checks: no user state, upstream service, or real processes.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
. "$ROOT_DIR/lib/provider.sh"
. "$ROOT_DIR/providers/ollama.sh"
fail() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
die() { fail "$*"; }
case $EXTRA_ENV in
  *CLAUDE_CODE_MAX_OUTPUT_TOKENS=*) fail 'profiles must not inject an output cap' ;;
esac
_base_extra_env=$EXTRA_ENV
[ "$MODEL" = qwen4-uncensored:35b-a3b-mlx ] || fail 'default must select qwen4-uncensored:35b-a3b-mlx'
[ "$EFFORT" = xhigh ] || fail 'default must request Qwen4 maximum xhigh'
apply_model_context_override "$MODEL"
apply_model_self_route "$MODEL"
[ "$CONTEXT_TOKENS" = 1048576 ] || fail 'Qwen4 client window must match 1M context'
for _tier in "$MODEL_OPUS" "$MODEL_SONNET" "$MODEL_HAIKU" "$MODEL_SUBAGENT"; do
  [ "$_tier" = "$MODEL" ] || fail 'all model tiers must use the selected Qwen4 model'
done

curl() {
  _stub_url=
  for _stub_arg do
    case $_stub_arg in http://*) _stub_url=$_stub_arg ;; esac
  done
  case $_stub_url in
    http://127.0.0.1:11434) printf 'Ollama running\n' ;;
    http://127.0.0.1:11434/api/show) printf '{"template":"{{ .Prompt }}","renderer":"qwen4"}' ;;
    http://127.0.0.1:11435/health)
      printf '{"service":"crouter-ollama-heartbeat","effort_cap":"%s","system_order_models":"%s"}' \
        "${CROUTER_TEST_EFFORT_CAP:-}" "${CROUTER_TEST_SYSTEM_ORDER:-}" ;;
    *) fail "unexpected network endpoint: $_stub_url" ;;
  esac
}
kill() { fail 'must reuse the matching relay without killing a process'; }
nohup() { fail 'must not spawn a real process'; }
lsof() { fail 'must not inspect real listeners'; }
sleep() { fail 'must not wait on a real process'; }

_main_model=qwen4-uncensored:35b-a3b-mlx
CROUTER_TEST_EFFORT_CAP= CROUTER_TEST_SYSTEM_ORDER=qwen4-uncensored:35b-a3b-mlx
ollama_model_plan "$_main_model"
eval "$PRE_START"
[ "$EFFORT" = xhigh ] || fail 'Qwen4 uncensored plan must select xhigh'
[ "$BASE_URL" = http://127.0.0.1:11435 ] || fail 'Qwen4 uncensored must use the Ollama relay'
[ "$CLIENT_OUTPUT_TOKENS" = 128000 ] || fail 'Qwen4 uncensored must set 128K client fallback'

_main_model=inkling-2-mini-unbound-v3
EXTRA_ENV=$_base_extra_env
CROUTER_TEST_EFFORT_CAP= CROUTER_TEST_SYSTEM_ORDER=
ollama_model_plan "$_main_model"
eval "$PRE_START"
[ "$EFFORT" = max ] || fail 'Inkling Unbound must select max effort'
[ "$CLIENT_OUTPUT_TOKENS" = 128000 ] || fail 'Inkling Unbound must set 128K client fallback'

_main_model=unrelated:custom
EXTRA_ENV=$_base_extra_env
ollama_model_plan "$_main_model"
eval "$PRE_START"
[ -z "$EFFORT" ] || fail 'unknown Ollama model must inherit backend effort default'
[ -z "$CLIENT_OUTPUT_TOKENS" ] || fail 'unknown Ollama model must not inherit scoped client fallback'
printf 'ok    Ollama active profiles (qwen4-uncensored, qwen4, inkling) preserve 1M context and effort isolation\n'
