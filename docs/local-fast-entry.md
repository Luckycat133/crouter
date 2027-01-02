# Local interactive startup

Interactive direct `crouter mlx-vlm`, `crouter llama-cpp`, `crouter bonsai`
and `crouter songe` launches open Claude Code while the selected provider's original startup
runs in an owned background worker. A private per-session HTTP loopback gate
holds up to 64 live requests until all original native identity and adapter
readiness checks pass. Pending input is not buffered by the gate. Once the
gate observes a canceled client, its queue slot is released; a local client
close alone is not proof that a paused remote socket has reported it. The
ready gate admits one live request at a time, yields to HTTP I/O between
admissions, and rechecks the exact process ownership asynchronously before
opening each native request. An aborted verification cannot later authorize
a dispatch. Active requests retain their concurrency; body uploads and native
response streams use backpressure and request-scoped cancellation, without
translation or replay. An early native response preserves status, body and
end-to-end headers, but closes a downstream connection with an unfinished
upload instead of treating it as reusable.

The gate uses an ephemeral frontend port. Configured native/adapter ports,
selected model, sealed client limits and backend inference defaults stay
unchanged; Songe publishes its verified worker-selected private adapter port.
Registry models use this same entry flow. An unknown context stays
unspecified at early client entry; Claude retains its own unknown-model
window and it is not replaced with a guessed large window or updated in place
after readiness. Synchronous launches can consume verified runtime context
before opening Claude. Splash's built-in provisional-context
behavior remains a separate contract. See [generic local models](generic-local-models.md).
The existing Anthropic/OpenAI adapters keep their original role behind the
gate; the gate itself does not translate messages.

For the built-in Bonsai and Inkling presets, the worker records the native
and adapter process generations after checking the actual metadata sockets.
The gate verifies its connected adapter peer before writing input; newly
started preset adapters independently verify each connected native peer.
A competing listener cannot become the worker's owned startup child.
These preset startup checks use `lsof` (the stock system binary on macOS);
if it is genuinely unavailable, the affected preset refuses unverifiable
startup rather than treating the port as empty. Planning and unrelated
providers do not depend on this check.
Compatible existing Inkling adapters can still be borrowed, but the worker
records them as unmanaged and leaves them running. The gate additionally
checks the native endpoint for such a borrower; this is not proof of a later
native connection inside an older standalone adapter. Existing synchronous
direct URLs retain checked handoff rather than an ongoing interactive gate.
The full ownership boundary is in [agent architecture](agent-architecture.md#retained-built-in-native-preset-lifecycle).

Songe also pins its private adapter's actual connected socket at the wait
gate. Its bounded startup snapshot independently proves the external
current-user service process, and its private protocol adapter verifies
each real Songe inference socket. A temporary replacement listener is
rejected without sending input or stopping the service; an unavailable or
ambiguous ownership inspector is not permission to use a bare port.
Synchronous Songe retains its checked private URL and the same bound
upstream connection checks. The external Songe learning service and its
internal native backend remain independently managed.

For scripts, `-p` / `--print` retains synchronous startup. To wait before
opening an interactive client as well:

```sh
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter mlx-vlm
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter llama-cpp
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter bonsai
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter songe
```

Help, version, catalogs, `--plan` and `--apply-only` do not start a backend.
A startup error that occurs before the frontend is published aborts the
launch; a later failure returns an actionable HTTP 503 without forwarding
input. Loss of the verified local startup worker after readiness also
invalidates pending and future dispatches, even if the previous backend port
is still listening. Readiness is separate from a successful generation or
tool call.

The parent records its verified worker and gate child PIDs and birth stamps
atomically in the private session directory before relying on them. A gate
must match its own exact parent-registered child identity, the actual
session parent and the worker registration. A duplicate or foreign gate
that never owns the session cannot stop its worker or acquire its lease; an
owner record alone is not permission to signal another process. A custom
`NODE_BIN` wrapper for deferred startup must `exec` Node rather than detach or
reparent the gate. Exit records
cooperative cancellation, stops only the verified gate and worker (including
when the gate crashed or had not imported yet), and preserves diagnostics on
startup or ambiguous/failed cleanup. The worker runs the original provider
stop hook, which stops only resources started by that session and leaves
compatible reused services running. Existing Claude sessions are not
modified. Production startup polling, the 15-second stop deadline, parent
watch interval and 30-minute transport limits are unchanged. Startup and
checked parent-stop deadlines use monotonic elapsed time; a cancelled
read-only inspection reaps its own helper, never force-kills a native model. Unified
`crouter all` still requires the relevant local endpoints to be running; it does not gain per-model startup.

Ollama keeps its existing service and relay checks: its native lazy loading
already allows client entry before model weights load. Splash retains the
[existing wait gate and context checks](splash-provider.md), including its
separate `SPLASH_WAIT_FOR_READY=1` override.

This is a startup ordering and transport change. Offline mock tests do not
measure real model-load time, interactive UI latency, inference speed or
model quality. Those require separate live evidence. Provider identity and
cleanup contracts are detailed in [agent architecture](agent-architecture.md).
