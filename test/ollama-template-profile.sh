#!/bin/sh
# Entirely offline provider-hook checks. All networking and process lifecycle
# operations are stubbed; only Node's JSON parser runs as a real child process.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_TMP=$(mktemp -d 2>/dev/null || mktemp -d -t crouter-template-profile)
trap 'rm -rf "$TEST_TMP"' EXIT INT TERM

fail() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
die() { printf 'provider refused: %s\n' "$*" >&2; exit 77; }

curl() {
  _stub_url=
  for _stub_arg do
    case $_stub_arg in http://*) _stub_url=$_stub_arg ;; esac
  done
  case $_stub_url in
    http://127.0.0.1:11434)
      printf 'Ollama is running\n'
      ;;
    http://127.0.0.1:11434/api/show)
      printf 'show\n' >>"$TEST_TMP/calls"
      printf '%s' "$SHOW_JSON"
      return "$SHOW_STATUS"
      ;;
    http://127.0.0.1:11435/health)
      printf 'health\n' >>"$TEST_TMP/calls"
      printf '%s' "$HEALTH_JSON"
      ;;
    *)
      printf 'unexpected-curl\n' >>"$TEST_TMP/lifecycle"
      return 99
      ;;
  esac
}
kill() { printf 'kill %s\n' "$*" >>"$TEST_TMP/lifecycle"; return 99; }
nohup() { printf 'nohup %s\n' "$*" >>"$TEST_TMP/lifecycle"; return 99; }
lsof() { printf 'lsof\n' >>"$TEST_TMP/lifecycle"; printf '987654321\n'; }
sleep() { printf 'sleep\n' >>"$TEST_TMP/lifecycle"; }

PATCHED='{"template":"{#CROUTER_QWEN_SYSTEM_ORDER_V1 padding#}{{ template_body }}"}'
UNPATCHED='{"template":"{{ original_template }}"}'
LEGACY_HEALTH='{"service":"crouter-ollama-heartbeat","effort_cap":""}'
PATCHED_HEALTH='{"service":"crouter-ollama-heartbeat","effort_cap":"","system_order_models":"qwen4:35b-a3b-mlx"}'

run_case() {
  _case_name=$1 SHOW_JSON=$2 SHOW_STATUS=$3 HEALTH_JSON=$4 _expected=$5
  : >"$TEST_TMP/lifecycle"
  : >"$TEST_TMP/calls"
  if (
    . "$ROOT_DIR/providers/ollama.sh"
    _main_model=qwen4:35b-a3b-mlx
    ollama_model_plan "$_main_model"
    eval "$PRE_START"
  ) >"$TEST_TMP/output" 2>&1; then
    _actual=0
  else
    _actual=$?
  fi
  if [ "$_actual" != "$_expected" ]; then
    cat "$TEST_TMP/output" >&2
    fail "$_case_name: expected exit $_expected, got $_actual"
  fi
  if [ -s "$TEST_TMP/lifecycle" ]; then
    cat "$TEST_TMP/lifecycle" >&2
    fail "$_case_name touched process lifecycle"
  fi
  grep -q '^show$' "$TEST_TMP/calls" || fail "$_case_name skipped template verification"
  if [ "$_expected" = 0 ]; then
    grep -q '^health$' "$TEST_TMP/calls" || fail "$_case_name skipped relay verification"
  fi
  printf 'ok    %s\n' "$_case_name"
}

run_case 'patched template reuses matching relay' "$PATCHED" 0 "$PATCHED_HEALTH" 0
run_case 'unpatched template reuses legacy relay' "$UNPATCHED" 0 "$LEGACY_HEALTH" 0
run_case 'system-field marker cannot enable preservation' \
  '{"template":"original","system":"{#CROUTER_QWEN_SYSTEM_ORDER_V1 padding#}"}' 0 "$LEGACY_HEALTH" 0
run_case 'modelfile-field marker cannot enable preservation' \
  '{"template":"original","modelfile":"{#CROUTER_QWEN_SYSTEM_ORDER_V1 padding#}"}' 0 "$LEGACY_HEALTH" 0
run_case 'non-prefix template marker cannot enable preservation' \
  '{"template":"original {#CROUTER_QWEN_SYSTEM_ORDER_V1 padding#}"}' 0 "$LEGACY_HEALTH" 0
run_case 'malformed JSON is rejected' '{' 0 "$LEGACY_HEALTH" 77
run_case 'missing template is rejected' '{"system":"anything"}' 0 "$LEGACY_HEALTH" 77
run_case 'non-string template is rejected' '{"template":null}' 0 "$LEGACY_HEALTH" 77
run_case 'API error is rejected even with valid marker in its body' "$PATCHED" 22 "$PATCHED_HEALTH" 77
run_case 'patched template refuses legacy relay without killing it' "$PATCHED" 0 "$LEGACY_HEALTH" 77
run_case 'unpatched template refuses preserving relay without killing it' "$UNPATCHED" 0 "$PATCHED_HEALTH" 77

run_qwen4_case() {
  _case_name=$1 _q4_model=$2 SHOW_JSON=$3 SHOW_STATUS=$4 HEALTH_JSON=$5 _expected=$6
  : >"$TEST_TMP/lifecycle"
  : >"$TEST_TMP/calls"
  if (
    . "$ROOT_DIR/providers/ollama.sh"
    _main_model=$_q4_model
    ollama_model_plan "$_main_model"
    eval "$PRE_START"
  ) >"$TEST_TMP/output" 2>&1; then
    _actual=0
  else
    _actual=$?
  fi
  if [ "$_actual" != "$_expected" ]; then
    cat "$TEST_TMP/output" >&2
    fail "$_case_name: expected exit $_expected, got $_actual"
  fi
  if [ -s "$TEST_TMP/lifecycle" ]; then
    cat "$TEST_TMP/lifecycle" >&2
    fail "$_case_name touched process lifecycle"
  fi
  grep -q '^show$' "$TEST_TMP/calls" || fail "$_case_name skipped template verification"
  printf 'ok    %s\n' "$_case_name"
}

run_qwen4_case 'qwen4 renderer enables system-order preservation for KV cache' \
  qwen4:35b-a3b-mlx \
  '{"template":"{{ .Prompt }}","renderer":"qwen4"}' 0 \
  '{"service":"crouter-ollama-heartbeat","effort_cap":"","system_order_models":"qwen4:35b-a3b-mlx"}' 0
run_qwen4_case 'qwen4-uncensored renderer enables system-order preservation for KV cache' \
  qwen4-uncensored:35b-a3b-mlx \
  '{"template":"{{ .Prompt }}","renderer":"qwen4"}' 0 \
  '{"service":"crouter-ollama-heartbeat","effort_cap":"","system_order_models":"qwen4-uncensored:35b-a3b-mlx"}' 0
run_qwen4_case 'qwen4 without qwen4 renderer refuses preserving relay' \
  qwen4:35b-a3b-mlx \
  '{"template":"{{ .Prompt }}","renderer":"qwen3.5"}' 0 \
  '{"service":"crouter-ollama-heartbeat","effort_cap":"","system_order_models":"qwen4:35b-a3b-mlx"}' 77
