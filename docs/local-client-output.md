# Local model defaults through Claude Code

Backend and client defaults have separate owners. Ollama/native launchers own
sampling, batch/microbatch, context allocation, KV cache and draft settings.
crouter owns the selected route, Claude-facing model identity and the client
request budget. Claude's explicit max_tokens can override a native output
fallback even while all other backend tuning remains effective.

## Exact client budget scope

Claude Code 2.1.332 defaults unknown model IDs to 32,000 and caps them at 128,000.
The configured local profiles use the supported 128,000 client fallback, not an
invented model-output capability. Explicit model/user output limits still win;
model maxOutputTokens remains unknown (null) and plans expose client budget/source.

| Provider | Canonical model | Client budget |
|---|---|---:|
| ollama | dflash/qwen3.8-27b | 128000 |
| ollama | abliterated-dflash/qwen3.8-27b | 128000 |
| ollama | qwen3.6-hauhau:35b-a3b-q4_k_p | 128000 |
| ollama | inkling-2-mini-unbound-v3 (1M native definition) | 128000 |
| bonsai | ternary-bonsai-2.5-27b | 128000 |
| mlx-vlm | inkling-2-mini:latest | 128000 |
| llama-cpp | inkling-2-mini-unbound-v3 | 128000 |

The standard and abliterated legacy DFlash tags keep the same policy when
pricing aliases are disabled; :latest aliases normalize normally. The Ollama
planner clears the fallback on every selection before applying the exact-ID
policy. Other Ollama models, including DeepSeek and the pre-existing MLX
Qwen route, retain their existing policy. Global bare-crouter target and saved
provider/model selection are not changed.

## Native inheritance is preserved

The standard public Qwen alias `dflash/qwen3.8-27b` and its abliterated
counterpart `abliterated-dflash/qwen3.8-27b` select native Ollama copies of
the respective DFlash manifests. Their saved model definitions own sampling,
context, batch and draft settings. The direct Ollama relay does not inject
those inference defaults. Claude's max_tokens remains an explicit output
request; the client fallback complements the native settings rather than
copying them into crouter. The default crouter ollama selection can remain
the saved abliterated variant. No model is loaded by plan/apply-only checks.

The [Inkling client contract](inkling-claude-output.md) explains why 128,000 is a
finite Claude software boundary, not unrestricted model generation. Existing
Claude processes retain their environment; the automatic model policy applies
to subsequent crouter launches. Native EOS, context capacity and explicit
request limits still apply. This does not claim 128K-output quality validation.

Verification uses isolated HOME/XDG, stub lifecycle boundaries, exact-alias
planning, explicit-budget precedence, unrelated-model negatives,
and real installed Claude against a synthetic loopback server. No real model
benchmark is required to establish the request and inheritance contract.

Sources:

- [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
- [Ollama OpenAI conversion](https://github.com/ollama/ollama/blob/main/openai/openai.go)

The installed Ollama Unbound definition declares context 1,048,576; its exact ID
and :latest alias receive that client window. This is separate from the direct
llama-cpp 512K profile and is a metadata mapping, not a new 1M-input test.
