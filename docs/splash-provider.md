# Splash provider

The `splash` provider runs Claude Code against [Splash](https://github.com/incoai/splash)'s
native Anthropic Messages API. It does not send requests through Ollama or
translate them to OpenAI Chat Completions. The existing `mlx-vlm`, `llama-cpp`
and `ollama` providers remain separate choices.

## Models and commands

| Friendly selection | Native model ID | Source | Default listener |
| --- | --- | --- | --- |
| `inkling` or `inkling-2-mini` | `local/inkling2-mini-nvfp4` | Official Inkling 2 Mini checkpoint, native NVFP4/MXFP8 | `http://127.0.0.1:11570` |
| `qwen3.6` or `qwen3.6-hauhau` | `local/qwen36-vision` | HauhauCS Qwen3.6 vision MLX | `http://127.0.0.1:11571` |

The declaration defaults to Inkling; an existing saved model selection can
still be used by normal crouter launch semantics. Select explicitly when
switching:

```sh
crouter splash --model inkling
crouter splash --model qwen3.6
```

The canonical IDs in the table are accepted too. Opus, Sonnet, Haiku,
subagent and small/fast requests all use the selected local model, rather
than crossing to a different backend. The provider adds no reasoning-effort
or output-budget override.

Inspection and save-only operations do not load a model:

```sh
crouter provider show splash
crouter models splash --list
crouter splash --model qwen3.6 --plan
crouter splash --model inkling --apply-only
```

A normal direct launch performs startup and readiness checks before launching
Claude Code. Catalog visibility and a saved plan are not evidence that a
backend is running or that inference has succeeded.

## Local installation and model sources

Install the [Splash CLI](https://github.com/incoai/splash#quick-start) and
provide local model and compatible DFlash2 draft directories. This provider
does not download weights or install Splash/Python dependencies. For example,
add the following to the repository's ignored `config.sh`:

```sh
export SPLASH_INKLING_MODEL_DIR='/path/to/Inkling-2-Mini'
export SPLASH_INKLING_DRAFT_DIR='/path/to/Inkling-2-Mini-DFlash2'
export SPLASH_QWEN36_MODEL_DIR='/path/to/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX'
export SPLASH_QWEN36_DRAFT_DIR='/path/to/Qwen3.6-35B-A3B-DFlash2'
```

Targets and drafts must be existing local directories. The Inkling entry
uses the original checkpoint directly; it does not require a separately
re-quantized MLX copy or an Unbound GGUF. The Qwen entry selects the vision
MLX directory, not a Darkbloom cache or an Ollama model alias.

Without overrides, model sources are read from
`$HOME/.local/share/splash/models/Inkling-2-Mini` and
`$HOME/.local/share/splash/models/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX`;
their drafts default to the corresponding `Inkling-2-Mini-DFlash2` and
`Qwen3.6-35B-A3B-DFlash2` directories under
`$HOME/.local/share/splash/drafts`.

Other local settings are optional:

| Setting | Default | Purpose |
| --- | --- | --- |
| `SPLASH_BIN` | `splash` from `PATH` | Splash executable |
| `SPLASH_INKLING_PORT` | `11570` | Inkling loopback listener |
| `SPLASH_QWEN36_PORT` | `11571` | Qwen3.6 loopback listener |
| `SPLASH_STATE_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/crouter/splash` | Private process/lease records and server logs |
| `SPLASH_STARTUP_TIMEOUT_SECONDS` | `900` | Readiness wait, not an inference timeout |

The two ports must be distinct integers from 1 to 65535. Keep source paths
local to `config.sh`; provider source does not contain machine-specific
volume paths or credentials.

## Splash defaults and client context

The lifecycle helper starts the selected model with only its native model ID,
local model and draft directories, and port. It does not pass inference
settings such as `--max-memory`, `--max-context`, sampling parameters,
reasoning effort, precision, cache quotas or concurrency. Splash retains its
own automatic planning and native defaults. Supplying an explicit local
matching draft is a source binding, not a change to drafting policy.

After Splash reports ready, crouter reads `maximum_context_tokens` from
`/status` and uses the smaller of that automatic capacity and the declared
native ceiling for the direct Claude client:

- Inkling: up to **1,010,000 tokens** in Splash.
- Qwen3.6: up to **262,144 tokens**.

These ceilings are planning metadata, not forced server allocations. The
value may be lower if Splash's automatic plan reports less. The runtime
client limit is a validated positive integer and cannot expand the sealed
plan. It does not change saved model state or add an inference context flag.
The same actual runtime window also sets the default
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`. An explicitly configured smaller
`AUTO_COMPACT_TOKENS` remains in force. If an explicit compaction window
exceeds the running server's automatic window, launch is rejected and the
session's lease is cleaned up rather than starting an incompatible client.
Claude's own output settings remain separate from a model output capability;
this provider declares no additional output cap.

The client environment follows Splash's native Claude integration:
`CLAUDE_CODE_AUTO_MODE_SERVER=0`, and `ANTHROPIC_SMALL_FAST_MODEL`, the
subagent model and all tier model variables point to the selected native ID.
These are client settings, not inference tuning. They do not change the
user's permission mode or global Claude configuration.

## Session ownership and conflicts

Inkling and Qwen use separate native listeners. The Node helper
[`lib/splash-runtime.js`](../lib/splash-runtime.js) manages processes and
session leases only; it is not an inference proxy.

For a managed server, startup checks the recorded process identity, native
`/status` model/instance/real target path, and `/v1/models` ID. Sessions using
the same source configuration share that server through separate leases.
Normal session cleanup releases its own lease; when cleanup releases the
last live lease, it stops only the verified managed process.

An unmanaged occupied port is rejected, even if it appears to serve the same
model. A listener with a changed model, source or process identity is not
adopted or killed. Stop or move the conflicting service yourself, or select
unused Splash ports in local configuration. Runtime records and logs live
under the per-model state directory with private permissions.

If lock recovery is interrupted or cannot verify an existing recovery
marker, the helper reports its state path and fails closed. Inspect that
state directory and the corresponding process ownership before recovering
it manually. It does not automatically delete an ambiguous marker or stop
another service to make recovery proceed.

## Unified gateway limitation

`crouter all` records distinct model-specific native endpoints. Inkling goes
to its listener and Qwen3.6 goes to its own, rather than both being sent to
the provider's default Inkling URL. That endpoint map is restricted to
unauthenticated, credential-free HTTP loopback sources.

The unified gateway **does not cold-start Splash models or acquire their
session leases**. The selected native backend must already be running when
an `all` request reaches it. A direct `crouter splash --model ...` session
can hold the corresponding managed backend while it remains active; when
the last lease is released, the listener stops. `all --check` does not start
backends or prove a live route. Existing gateway sessions retain their
original route snapshots.

Unified catalog windows remain declared model metadata, not a live
per-model Claude Code context switch. Use the direct provider launch when
the session needs the client window derived from Splash's current automatic
plan. See [model context metadata](agent-architecture.md#model-context-metadata)
for the gateway's existing client limitation.

## Verification scope

The provider contract and lifecycle checks are separate from real model
inference and Claude Code acceptance. Offline fixtures use fake Splash
processes and temporary state; they do not establish model quality, live
tool use or performance. Consult the actual test run and live acceptance
record for the installed revision rather than treating this configuration
guide as a test result.
