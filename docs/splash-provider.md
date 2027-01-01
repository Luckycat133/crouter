# Splash provider

The `splash` provider runs Claude Code against [Splash](https://github.com/incoai/splash)'s
native Anthropic Messages API. It does not send requests through Ollama or
translate them to OpenAI Chat Completions. The existing `mlx-vlm`, `llama-cpp`
and `ollama` providers remain separate choices.

## Built-in models and commands

| Friendly selection | Served model ID | Source | Default listener |
| --- | --- | --- | --- |
| `inkling` or `inkling-2-mini` | `inkling-2-mini` | Official Inkling 2 Mini checkpoint, native NVFP4/MXFP8 | `http://127.0.0.1:11570` |
| `qwen3.6` or `qwen3.6-hauhau` | `hauhau/qwen3.6-35b-a3b` | HauhauCS Qwen3.6 vision MLX | `http://127.0.0.1:11571` |
| `qwen3.8` or `qwen3.8-original` | `splash/qwen3.8-27b` | EigenLabs Qwen3.8 27B original-weight 4bit MLX conversion | `http://127.0.0.1:11572` |
| `qwen3.8-huihui` or `qwen3.8-abliterated` | `splash-huihui/qwen3.8-27b` | Huihui Qwen3.8 27B Abliterated 4bit MLX | `http://127.0.0.1:11573` |
| `inkling-unbound` or `inkling-unbound-v3` | `inkling-2-mini-unbound-v3` | Inkling 2 Mini Unbound v3 Q4_K_M GGUF with vision projector | `http://127.0.0.1:11574` |
| `qwen4` or `qwen4-35b-a3b` | `splash/qwen4-35b-a3b` | Qwen4 35B-A3B MLX directory or GGUF + optional vision projector | `http://127.0.0.1:11577` |

Additional Splash models can be registered with a local source directory
using [generic local models](generic-local-models.md). The five rows above
are built-in presets, not a restriction on the registry. Registered entries
retain their own public ID, source and ports; an exact same-ID registration
explicitly overrides that preset for future launches. No registration changes
the current backend or default selection. Exact registered IDs resolve before
legacy aliases, so an explicitly registered `inkling` selects that registry
profile. Generic public names requiring normalization use private hashed
engine IDs plus official served-name aliases; public responses and usage keep
the registered name. Built-in model identities remain unchanged.

The declaration defaults to Inkling; an existing saved model selection can
still be used by normal crouter launch semantics. Select explicitly when
switching:

```sh
crouter splash --model inkling
crouter splash --model inkling-unbound
crouter splash --model qwen3.6
crouter splash --model qwen3.8
crouter splash --model qwen3.8-huihui
```

The previous full IDs `local/inkling2-mini-nvfp4` and `local/qwen36-vision`
remain accepted aliases for `inkling-2-mini` and `hauhau/qwen3.6-35b-a3b`.
The short commands above are unchanged. The legacy
`local/inkling-unbound-gguf` ID aliases `inkling-2-mini-unbound-v3`.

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

An interactive direct launch can open Claude Code before loading finishes;
its session gate checks full native readiness before forwarding any request.
`-p` / `--print` launches wait synchronously for readiness before starting
Claude Code. Help, version, `--plan` and `--apply-only` do not start a backend.
Catalog visibility and a saved plan are not evidence that a backend is
running or that inference has succeeded.

## Local installation and model sources

Install the [Splash CLI](https://github.com/incoai/splash#quick-start) and
provide local model sources and compatible DFlash2 draft directories. This
provider does not download weights or install Splash/Python dependencies. For example,
add the following to the repository's ignored `config.sh`:

```sh
export SPLASH_INKLING_MODEL_DIR='/path/to/Inkling-2-Mini'
export SPLASH_INKLING_DRAFT_DIR='/path/to/Inkling-2-Mini-DFlash2'
export SPLASH_INKLING_UNBOUND_MODEL_FILE='/path/to/Inkling-2-Mini-Unbound-v3-Q4_K_M.gguf'
export SPLASH_INKLING_UNBOUND_MMPROJ_FILE='/path/to/mmproj.gguf'
export SPLASH_INKLING_UNBOUND_DRAFT_DIR='/path/to/Inkling-2-Mini-DFlash2'
export SPLASH_QWEN36_MODEL_DIR='/path/to/Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX'
export SPLASH_QWEN36_DRAFT_DIR='/path/to/Qwen3.6-35B-A3B-DFlash2'
export SPLASH_QWEN38_MODEL_DIR='/path/to/Qwen3.8-27B-EigenLabs-4bit-mtp'
export SPLASH_QWEN38_DRAFT_DIR='/path/to/Qwen3.8-27B-DFlash2'
export SPLASH_QWEN38_HUIHUI_MODEL_DIR='/path/to/Qwen3.8-27B-Huihui-Abliterated-MLX-4bit/4bit'
export SPLASH_QWEN38_HUIHUI_DRAFT_DIR='/path/to/Qwen3.8-27B-DFlash2'
export SPLASH_QWEN4_MODEL_FILE='/path/to/Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00001-of-00002.gguf' # or SPLASH_QWEN4_MODEL_DIR for an MLX dir
export SPLASH_QWEN4_MMPROJ_FILE='/path/to/mmproj-BF16.gguf' # optional, only with GGUF target
export SPLASH_QWEN4_DRAFT_DIR='/path/to/Qwen4-35B-A3B-Dflash2'
```

The checkpoint-directory targets and all drafts must be existing local
directories. Inkling Unbound requires a GGUF file target and an existing GGUF
vision projector file. Qwen4 accepts either a local MLX checkpoint directory
(`SPLASH_QWEN4_MODEL_DIR`) or a local GGUF file (`SPLASH_QWEN4_MODEL_FILE` /
`SPLASH_QWEN4_MODEL_DIR`) with an optional GGUF vision projector file
(`SPLASH_QWEN4_MMPROJ_FILE`). The official Inkling entry uses the
original checkpoint directly and does not require a separately re-quantized
MLX copy. The Unbound entry selects its own GGUF and projector sources. The
Qwen3.6 entry selects the vision MLX directory. Qwen3.8 entries bind their respective existing MLX checkpoint
directories and do not start Darkbloom or route through an Ollama model alias.

Without overrides, the four checkpoint-directory sources are read under
`$HOME/.local/share/splash/models`:

- `Inkling-2-Mini`
- `Qwen3.6-HauhauCS-Aggressive-oQ4-vision-MLX`
- `Qwen3.8-27B-EigenLabs-4bit-mtp`
- `Qwen3.8-27B-Huihui-Abliterated-MLX-4bit/4bit`

Drafts default under `$HOME/.local/share/splash/drafts` to
`Inkling-2-Mini-DFlash2`, `Qwen3.6-35B-A3B-DFlash2` and
`Qwen3.8-27B-DFlash2`, respectively. Both Qwen3.8 variants share the default
matching draft directory; `SPLASH_QWEN38_HUIHUI_DRAFT_DIR` overrides the
Huihui draft independently and otherwise inherits `SPLASH_QWEN38_DRAFT_DIR`.

Bind the Unbound model and projector with the corresponding `_MODEL_FILE`
and `_MMPROJ_FILE` variables. Its `_DRAFT_DIR` otherwise inherits
`SPLASH_INKLING_DRAFT_DIR` and the default `Inkling-2-Mini-DFlash2` draft.
The file paths select source artifacts; they do not change inference tuning.

Other local settings are optional:

| Setting | Default | Purpose |
| --- | --- | --- |
| `SPLASH_BIN` | `splash` from `PATH` | Splash executable |
| `SPLASH_INKLING_PORT` | `11570` | Inkling loopback listener |
| `SPLASH_QWEN36_PORT` | `11571` | Qwen3.6 loopback listener |
| `SPLASH_QWEN38_PORT` | `11572` | Qwen3.8 original-weight loopback listener |
| `SPLASH_QWEN38_HUIHUI_PORT` | `11573` | Qwen3.8 Huihui loopback listener |
| `SPLASH_INKLING_UNBOUND_PORT` | `11574` | Inkling Unbound GGUF loopback listener |
| `SPLASH_QWEN4_PORT` | `11577` | Qwen4 loopback listener |
| `SPLASH_STATE_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/crouter/splash` | Private process/lease records and server logs |
| `SPLASH_STARTUP_TIMEOUT_SECONDS` | `900` | Readiness wait, not an inference timeout |

All six ports must be distinct integers from 1 to 65535. Keep source paths
local to `config.sh`; provider source does not contain machine-specific
volume paths or credentials.

## Splash defaults and client context

The lifecycle helper starts the selected model with its engine model ID,
local model source, draft directory, optional/required GGUF projector file and port.
Among these built-in presets, Unbound GGUF and GGUF-backed Qwen4 add `--mmproj` when
configured; directory-backed selections keep their checkpoint-directory source flags.

Splash requires an owner/repository engine ID. Official Inkling and Unbound
therefore use `splash/inkling-2-mini` and
`splash/inkling-2-mini-unbound-v3` internally, with the official API identity
flags `--served-model-name` set to the corresponding readable public ID and
`--announce-served-name`. `/status.instance.model` reports the internal engine
ID; `/v1/models` lists the public ID first as well as the engine ID. Responses
and client usage records retain `inkling-2-mini` or
`inkling-2-mini-unbound-v3`. The slash-qualified Qwen IDs are unchanged.
These two API alias flags control identity, not inference tuning.

The helper does not pass inference settings such as `--max-memory`, `--max-context`, sampling parameters,
reasoning effort, precision, cache quotas or concurrency. Splash retains its
own automatic planning and native defaults. Supplying an explicit local
matching draft is a source binding, not a change to drafting policy.

Interactive direct launches open Claude Code while backend acquisition runs
in the background. Each interactive session uses its own HTTP loopback wait
gate on an ephemeral port; the model's fixed native backend port is unchanged. The gate holds
requests until the lifecycle helper has verified the managed process,
source, instance, engine/public model IDs and native readiness. The helper
publishes a receipt bound to the immutable runtime configuration, native
process birth/instance and exactly one session lease. Each interactive
admission re-reads the sealed ready registry record and proves the actual
connected TCP peer belongs to that native process before attaching the HTTP
writer. This connection is not pooled or replaced after verification. A
removed lease, changed record generation or exited process invalidates that
gate's own queued/active requests, not siblings sharing the same native.
Failure to verify a new socket rejects that request before input is sent.
Native request bodies, response streams and downstream keep-alive semantics
are preserved; the gate does not translate, change inference settings or
replay requests.

A 250 ms startup grace period lets an already ready backend return its
`maximum_context_tokens`. The direct client then uses the smaller of that
automatic capacity and the declared native ceiling:

- Official Inkling and Inkling Unbound: up to **1,010,000 tokens** in Splash.
- Qwen3.6 and both Qwen3.8 variants: up to **262,144 tokens**.

If acquisition is still pending after that grace period, Claude starts with
the declared ceiling provisionally. The private gate `frontend.json` marks
this launch declaration with `context_pending: true`; it is not evidence
that Splash has allocated that capacity. These ceilings are client planning
metadata, not forced server allocations. If the verified native capacity is
smaller than the client window already declared, the gate returns a clear
HTTP 503 with the selected model's recovery command. Exit the session and
use `SPLASH_WAIT_FOR_READY=1` on the next launch to wait synchronously for
actual context, for example:

```sh
SPLASH_WAIT_FOR_READY=1 crouter splash --model inkling
```

Use the model ID from the error's command. Re-entering without that override
could repeat the provisional-capacity mismatch after last-lease cleanup
stops a cold backend. The override does not cache context, keep a backend
alive, or change model inference parameters. The gate does not silently
truncate input or enlarge Splash's automatic capacity. Existing
Claude processes cannot have their launch-time window changed in place.

A runtime window obtained before client launch is a validated positive
integer and cannot expand the sealed plan. It also sets the default
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`. An explicitly configured smaller
`AUTO_COMPACT_TOKENS` remains in force; a value exceeding the known native
window rejects launch and cleans up the session's lease. A cold launch's
provisional context and compaction settings remain subject to the gate's
capacity check before requests are forwarded. None of these client limits
changes saved model state or adds an inference context flag.
`-p` / `--print` scripts retain the synchronous path: wait for verified
readiness, verify the exact committed lease/native receipt again before
handoff, declare the actual bounded context, and use the native backend URL
directly. They do not use the early interactive gate or provisional context;
after a direct socket handoff the external client owns its connections, so
the gate's continuous per-request verification does not apply. The composed
Songe native binding likewise retains its existing direct upstream contract.
`SPLASH_WAIT_FOR_READY=1` selects this same synchronous path for an
interactive launch.
Claude's own output settings remain separate from a model output capability;
this provider declares no additional output cap.

The client environment follows Splash's native Claude integration:
`CLAUDE_CODE_AUTO_MODE_SERVER=0`, and `ANTHROPIC_SMALL_FAST_MODEL`, the
subagent model and all tier model variables point to the selected native ID.
These are client settings, not inference tuning. They do not change the
user's permission mode or global Claude configuration.

## Session ownership and conflicts

Each model variant uses its own native listener. The Node helper
[`lib/splash-runtime.js`](../lib/splash-runtime.js) manages processes and
session leases. A separate per-session loopback gate waits for acquisition
and forwards the native HTTP transport. The existing acquire/release helper
and its backend ownership checks remain the authority for readiness and
cleanup.

For a managed server, startup checks the recorded process identity, native
`/status` engine model/instance/real target path, and `/v1/models` served and
engine IDs. Each metadata probe first proves the exact server-side TCP socket
by kernel ownership evidence, not an HTTP-reported PID. Linux checks the
reverse loopback tuple and registered process's socket descriptor via procfs;
if unavailable it can use `lsof`. macOS uses the stock system `lsof`
(including its absolute system path when omitted from PATH). An unproven
connection receives no HTTP bytes. A completed TCP handshake can precede
the native process accepting its socket; the gate treats that observation
as pending, bounded by the existing two-second status/proof budget, not
as ownership. Missing inspection support is reported before loading a new
native model. Sessions using
the same source configuration share that server through separate leases.
Normal session cleanup stops its own wait gate and releases its own lease;
when cleanup releases the last live lease, the helper stops only the
verified managed process. Both the synchronous launcher and the interactive
gate allocate a private exact lease claim before starting acquisition.
A truncated result or cancelled startup can therefore release the same
claim; the original parent can recover its registered gate's claim after
verifying that gate has exited. It does not stop another session's gate or
modify an already running Claude session.

The six legacy model kinds use model and sorted listener-port locks in their
configured Splash state directory. The private record reserves its port
while any live lease remains, even if the native listener exits. A later
session cannot replace that failed runtime or steal its port until the old
leases are released. Distinct port sets can start concurrently. A complete
lock generation is retired by atomic rename, never by recursively removing
the public lock path while another waiter may publish a replacement.

Last-lease release verifies the native instance and source, then durably
records the draining phase before sending SIGTERM. An exact release retry
or a subsequent acquisition can complete a known partially drained process
even after its HTTP listener closes. The original 100 polls at 100 ms
graceful termination budget remains; there is no forced kill. Schema-1
legacy records are accepted after identity verification; new phase records
are sealed. A newly started detached process must be registered before its
lock becomes recoverable. An interrupted spawn without provable registration
is deliberately preserved for inspection rather than guessed from its port.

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

`crouter all` records distinct model-specific native endpoints. Official
Inkling, Inkling Unbound, Qwen3.6 and both Qwen3.8 variants go to their own
listeners rather than all being sent to the provider's default Inkling URL. That endpoint map is restricted to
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

## Usage identity and pricing

New persisted Claude Code records identify Inkling as `inkling-2-mini` and
Hauhau Qwen3.6 as `hauhau/qwen3.6-35b-a3b`, so Vibe Usage can show readable
model names. The official pricing table currently has no supported reference
price for either model; their cost estimate remains **zero**. Token accounting
and the recorded model name remain separate from price availability. No
substitute price or false Claude identity is used.

The Unbound entry uses the readable `inkling-2-mini-unbound-v3` ID for new
client records. On **2026-11-29**, real Unbound native and Claude Code
acceptance passed, including streaming, tool use and unified-gateway routing.
Splash reported vision enabled, automatic memory planning, no reasoning-effort
override and a 1,010,000-token context. The internal status engine ID was
`splash/inkling-2-mini-unbound-v3`; API responses and the persisted Claude
record used `inkling-2-mini-unbound-v3`. The official Vibe Usage parser read
that real record as **5,109 input / 41 output tokens, zero cache tokens**.
Ingestion accepted the record, and authenticated server readback confirmed
the readable model name with a **zero** unsupported reference-cost estimate.
The managed backend was released normally after the test. This validates the
Unbound route; it does not claim a new live test of official Inkling.
The independent llama.cpp and Ollama Unbound routes retain their existing
identities and lifecycle.

An already running backend or Claude session retains its original model
identity. Let all sessions using that backend exit normally, then launch the
same short command again to apply the new name. Startup reports a migration
conflict if a backend with the previous identity is still active; it does not
rename or stop that backend. If the recorded process identity cannot be
verified while its PID remains alive, lifecycle operations fail closed and
preserve its server record and session leases. The model source, draft, port
and automatic inference settings remain unchanged.

Existing Vibe Usage history keeps its recorded model IDs. There is no safe
supported service API for renaming those historical records, so this change
applies only to newly persisted client records after the backend transition.

Qwen3.8 original-weight and Huihui requests retain the distinct native IDs
`splash/qwen3.8-27b` and `splash-huihui/qwen3.8-27b` in Claude Code usage
records. Both preserve the `qwen3.8-27b` basename for a usage service's model
price lookup without presenting either checkpoint as a Claude model.
Token ingestion, price recognition and successful remote synchronization
are separate checks; selecting a model or receiving a successful response
does not establish all three.

On **2026-11-29**, both models passed native Messages, streaming, tool use,
unified-gateway routing and real Claude Code acceptance. The official Vibe
Usage parser read the persisted Claude transcripts, and its ingestion
endpoint accepted both records without dropping either. Authenticated
server readback confirmed:

| Native model ID | Input tokens | Output tokens | Reference-cost estimate (USD) |
| --- | ---: | ---: | ---: |
| `splash/qwen3.8-27b` | 4,350 | 389 | 0.003342 |
| `splash-huihui/qwen3.8-27b` | 4,356 | 158 | 0.002652 |

Those records were priced at the recognized base rates of USD 0.50 input,
USD 3.00 output and USD 0.10 cache-read per million tokens. These are
**reference-cost estimates**, not a charge from the local Splash backend.
The readback verifies parser ingestion and server-side price recognition;
it does not establish every cloud-provider UI view or future pricing.
Use the live acceptance record for the installed revision and recheck when
upgrading the usage service's parser or pricing catalog.

## Verification scope

The provider contract and lifecycle checks are separate from real model
inference and Claude Code acceptance. Offline fixtures use fake Splash
processes and temporary state; they do not establish model quality, live
tool use or performance. The early-launch gate is a startup ordering and
transport contract; its documented grace period is not a measured model-load
or interactive UI speedup. Mock checks and real model/UI timing must be
reported separately. Consult the actual test run and live acceptance
record for the installed revision rather than treating this configuration
guide as a test result.
