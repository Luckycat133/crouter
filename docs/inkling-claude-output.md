# Inkling output budgets in Claude Code

Verified against Claude Code2.1.332 and its current official documentation on
2026-11-28. Inkling keeps its real IDs, `inkling-2-mini-unbound-v3` and
`inkling-2-mini:latest`; it is not presented as a Claude model.

## Client fallback and model capability are separate

Claude Code treats these IDs as unknown and defaults requests to32,000 output
tokens. Its supported unknown-model ceiling is128,000. Zero and negative values
do not mean unlimited; setting a larger value is capped by the client. Its
custom-model boolean capabilities do not declare a numeric output ceiling.
There is no supported unrestricted-output setting or gateway capability field
that removes this limit for these IDs.

The `llama-cpp` and `mlx-vlm` providers and the exact Ollama Unbound v3
profile declare `CLIENT_OUTPUT_TOKENS=128000`. The launch environment uses
this only when an explicit model/user `MAX_OUTPUT_TOKENS` is absent. The model capability field
`maxOutputTokens` remains null; the plan exposes the configured client setting
as `client.outputBudgetTokens`, with `client.outputBudgetSource` identifying
`provider-client-fallback` or `model-limit`. This is the value passed to Claude
Code, which may apply its own ceiling; it is not a model capability guarantee.

The native `llama-cpp` Unbound profile defaults to 524,288 tokens and can
declare 1,048,576 with a matching runtime. The Ollama Unbound profile and the
original MLX model declare 1,048,576. EOS, stops,
available context and explicit request budgets still apply. Native Unbound can retain
`--n-predict -1`; Claude Code still sends a finite per-request `max_tokens`.
The MLX service's finite32768 fallback is overridden by explicit client budgets
rather than clamping them. It prechecks input+requested output against context.

No global Claude settings, installed Claude binary, native sampling/KV/cache/
draft defaults or unrelated provider budgets are changed. Already-running
Claude sessions keep their existing environment; the provider fallback applies
when a new session is started. CLI `max-turns` used by a test is not a
production Agent-turn limit.

## Evidence and verification boundaries

Focused offline fixtures cover provider loading/reset, plan metadata,
explicit-output precedence and the environment received by a stub Claude.
A separate acceptance run uses the installed Claude Code binary through the
real crouter dispatcher against a synthetic loopback Messages server; the
model-service lifecycle is replaced only in that temporary fixture. Capturing
its `max_tokens` proves the actual client request setting without loading a
model. It does not establish128K-output quality or physical capacity.

Sources:

- [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
- [Custom model context configuration](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id)
- [Model picker fields](https://code.claude.com/docs/en/settings-reference#modelpicker)
- [Gateway discovery](https://code.claude.com/docs/en/llm-gateway-protocol#model-discovery)

The same client ceiling is now also applied to the configured Qwen DFlash/Hauhau
and Bonsai2.5 profiles. See [the local-model contract](local-client-output.md)
for exact IDs, Songe mapping and unchanged backend ownership.
