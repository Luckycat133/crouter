# Local interactive startup

Interactive direct `crouter mlx-vlm`, `crouter llama-cpp` and `crouter bonsai`
launches open Claude Code while the selected provider's original startup
runs in an owned background worker. A private per-session HTTP loopback gate
holds the first request, and any other pending requests, until all original
native identity and adapter readiness checks pass. It then forwards the
existing request body and response stream unchanged, without replay.

The gate uses an ephemeral frontend port. Native and adapter ports, selected
model, sealed client limits and backend inference defaults stay unchanged.
Registry models use this same entry flow. An unknown context stays
unspecified at early client entry; Claude retains its own unknown-model
window and it is not replaced with a guessed large window or updated in place
after readiness. Synchronous launches can consume verified runtime context
before opening Claude. Splash's built-in provisional-context
behavior remains a separate contract. See [generic local models](generic-local-models.md).
The existing Anthropic/OpenAI adapters keep their original role behind the
gate; the gate itself does not translate messages.

For scripts, `-p` / `--print` retains synchronous startup. To wait before
opening an interactive client as well:

```sh
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter mlx-vlm
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter llama-cpp
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter bonsai
```

Help, version, catalogs, `--plan` and `--apply-only` do not start a backend.
A startup error is reported rather than forwarding requests to an unverified
service. Readiness is separate from a successful generation or tool call.

Exit stops only the session's own gate and worker. The worker runs the
original provider stop hook, which stops only resources started by that
session and leaves compatible reused services running. Existing Claude
sessions are not modified. Unified `crouter all` still requires the relevant
local endpoints to be running; it does not gain per-model startup.

Ollama keeps its existing service and relay checks: its native lazy loading
already allows client entry before model weights load. Splash retains the
[existing wait gate and context checks](splash-provider.md), including its
separate `SPLASH_WAIT_FOR_READY=1` override.

This is a startup ordering and transport change. Offline mock tests do not
measure real model-load time, interactive UI latency, inference speed or
model quality. Those require separate live evidence. Provider identity and
cleanup contracts are detailed in [agent architecture](agent-architecture.md).
