# Local model defaults through Claude Code

Backend and client defaults have separate owners. Ollama/native launchers own
sampling, batch/microbatch, context allocation, KV cache and draft settings.
crouter owns the selected route, Claude-facing model identity and the client
request budget. Claude's explicit max_tokens can override a native output
fallback even while all other backend tuning remains effective.

## Exact client budget scope

Claude Code2.1.332 defaults unknown model IDs to32000 and caps them at128000.
The configured local profiles use the supported128000 client fallback, not an
invented model-output capability. Explicit model/user output limits still win;
model maxOutputTokens remains unknown(null) and plans expose client budget/source.

| Provider | Canonical model | Client budget |
|---|---|---:|
| ollama | dflash/qwen3.8-27b |128000|
| ollama | abliterated-dflash/qwen3.8-27b |128000|
| ollama | qwen3.6-hauhau:35b-a3b-q4_k_p |128000|
| ollama | inkling-2-mini-unbound-v3 (1M native definition) |128000|
| bonsai | ternary-bonsai-2.5-27b |128000|
| mlx-vlm | inkling-2-mini:latest |128000|
| llama-cpp | inkling-2-mini-unbound-v3 |128000|

The standard and abliterated legacy DFlash tags keep the same policy when
pricing aliases are disabled; :latest aliases normalize normally. The Ollama
planner clears the fallback on every selection and sets it before the Songe
early return. Other Ollama models, including DeepSeek and the pre-existing MLX
Qwen route, retain their existing policy. Global bare-crouter target and saved
provider/model selection are not changed.

## Native inheritance is preserved

With Songe enabled, the standard public Qwen alias maps to
songe/qwen3.8-27b-dflash, bound to qwen3.8:27b-dflash; the abliterated alias maps
to songe/qwen3.8-abliterated-27b-dflash, bound to the corresponding old Ollama
tag. Metadata inspection found each old/new alias pair has identical target,
projector, corrected draft, template and parameters. Existing runner logs show
Q8 K/V, DF2 max7, batch512/micro512,262144 context and one sequence.

The inheritance-mode adapter does not inject default temperature/top_p/top_k,
num_batch or num_ctx. Songe forwards the selected native model request without
resetting those defaults. Claude's max_tokens remains an explicit output
request; fixing its fallback complements the native tuning rather than copying
native options into crouter. The default crouter ollama selection can remain
the saved abliterated variant. No model is loaded by plan/apply-only checks.

The [Inkling client contract](inkling-claude-output.md) explains why128000 is a
finite Claude software boundary, not unrestricted model generation. Existing
Claude processes retain their environment; the automatic model policy applies
to subsequent crouter launches. Native EOS, context capacity and explicit
request limits still apply. This does not claim128K-output quality validation.

Verification uses isolated HOME/XDG, stub lifecycle boundaries, exact alias and
Songe on/off planning, explicit-budget precedence, unrelated-model negatives,
and real installed Claude against a synthetic loopback server. No real model
benchmark is required to establish the request and inheritance contract.

Sources:

- [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
- [Ollama OpenAI conversion](https://github.com/ollama/ollama/blob/main/openai/openai.go)

The installed Ollama Unbound definition declares context1048576; its exact ID
and :latest alias receive that client window. This is separate from the direct
llama-cpp512K profile and is a metadata mapping, not a new1M-input test.
