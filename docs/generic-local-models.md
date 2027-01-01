# Generic local models

`mlx-vlm`, `llama-cpp`, `splash` and `bonsai` accept local model profiles in
addition to their built-in presets. The backend must support the checkpoint
format and architecture. This adds MLX-VLM, llama.cpp and Splash execution;
it does not add MLX-LM. Weights, compatible Python packages and any required
custom backend binaries must already be installed. crouter does not install
or download them.

## Register and select

These examples use placeholder absolute paths; replace them with your files:

```sh
crouter models mlx-vlm --add-local my-vision-mlx \
  --source /absolute/models/MyVisionMLX \
  --python /absolute/venvs/mlx/bin/python3 \
  --native-port 8090 --adapter-port 11450
crouter models llama-cpp --add-local my-text-gguf \
  --source /absolute/models/MyText/model.gguf \
  --binary /absolute/bin/llama-server \
  --native-port 8091 --adapter-port 11451
crouter models mlx-vlm --list
crouter mlx-vlm --model my-vision-mlx
crouter llama-cpp --model my-text-gguf
```

Registration performs local filesystem/configuration validation, writes the
registry and leaves the default selection unchanged. The bounded registry
(1 MiB / 4096 entries) is read from a checked regular file descriptor.
Registration publishes a complete private writer lock, stages and reads back
the proposed mode-600 document in the destination directory, and verifies the
previous file identity and candidate's local source before replacing it.
A reported write failure compensates only the verified installed inode; an
unverifiable result leaves its recovery lock for inspection, not blind
overwrite. Readers also refuse an interrupted/in-progress writer. Check
`local-models.json.lock` next to the registry before manually retiring an
interrupted lock; the lock's PID/token is diagnostic, not permission to
remove another process's lock.
Registration does not start a backend or prove successful model loading.
New IDs and their explicit known limits appear in model lists, home/pickers,
local JSON and unified endpoint metadata. `crouter all` still requires an
already running endpoint; it gains no per-model cold start. Its registered
exact endpoint is the actual transport destination, not a model label on
the provider’s implicit base socket. A distinct explicit endpoint does not
borrow that base socket’s ownership proof.

The full registration shape is:

```text
crouter models <mlx-vlm|llama-cpp|splash|bonsai> --add-local ID --source /absolute/path
  [--backend mlx-vlm|llama-cpp] [--python /path/to/python] [--binary /path/to/server]
  [--draft /absolute/path] [--mmproj /absolute/projector.gguf]
  [--native-port N] [--adapter-port N]
  [--context N] [--max-output N] [--effort LEVEL]
  [--arg ARG ...] [--replace]
```

`--backend` is required for Bonsai and selects MLX-VLM or llama.cpp; the other
providers use their own backend. `--python` chooses the MLX-VLM interpreter;
`--binary` chooses the Splash/llama.cpp executable, including a required
custom fork. Registration rejects `--binary` for MLX-VLM and `--python` for
llama.cpp/Splash rather than silently ignoring them. Defaults use installed
`python3`, `splash` or `llama-server` from PATH. A generic stock executable is not a replacement for a checkpoint's
required custom loader or binary. Source is an MLX/Splash local model
directory or a llama.cpp GGUF file. Optional draft paths must match the
backend's directory/file format; a llama.cpp draft also needs an explicit
algorithm supported by the installed build, for example
`--arg=--spec-type --arg draft-dflash2` when that build and draft require it.
crouter does not guess a speculation algorithm across checkpoints. Only GGUF
projector files are supported; MLX-VLM cannot attach a separate GGUF projector.

Use distinct native and adapter ports for profiles that may run together.
`--arg` repeats one argv element at a time (`--arg=--some-flag` for a value
starting with a dash); it never executes a shell command. Managed source,
identity, credentials and listener flags cannot be overridden this way.
Context/output/effort options are explicit client metadata, not automatic
backend allocation instructions. Omit them when unknown.

## Registry and overrides

The file is `CROUTER_LOCAL_MODELS_FILE` when set, otherwise
`${XDG_CONFIG_HOME:-$HOME/.config}/crouter/local-models.json`. Its shape is
`{"schema":1,"models":[...]}`. See the
[example configuration](../configs/local-models.example.json). Per-model fields
include `provider`, `id`, `source`, optional `backend`, `python`, `binary`,
`draft`, `mmproj`, `nativePort`, `adapterPort`, `contextTokens`,
`maxOutputTokens`, `effort` and `extraArgs` (an argv string array).

Paths in raw JSON, and the configured registry path, may use braced
environment references such as `${MODEL_LIBRARY_ROOT}/MyVisionMLX`; they
must resolve to absolute local paths. This is environment expansion, not
shell evaluation. A configured directory alias is canonicalized, and model
asset symlinks retain their normal realpath behavior. The final registry
file itself must be a regular file, not a symlink or hard link, so registration
cannot silently split or replace the intended stored configuration. IDs are stable
public model names, for example `my-vision-mlx`; retain meaningful names for
usage records. IDs cannot start with `-` or contain empty, `.` or `..` path
segments. Exact registered IDs take precedence over legacy aliases: explicitly
registering Splash `inkling`, for example, makes that exact selection resolve
to its registry entry. Splash public names containing `@`, brackets, nested
slashes or long segments use a private hashed engine ID when needed, with
official served-name aliases preserving the public name in responses and
usage. Existing built-in identities are unchanged. A readable ID does not
create a supported price in Vibe Usage or prove that ingestion has happened.

A registry entry for an exact provider/ID explicitly overrides its built-in
preset for future launches. Initial registration of a built-in ID is already
such an override; `--replace` is required when replacing an existing registry
entry. Remove that entry from the registry to restore built-in resolution.
Current sessions, selected defaults and existing runtime files are unchanged.
Directory consumers carry one checked registry revision across providers and
through model selection into the direct launch/save planner. A concurrent
replacement or deletion while a picker is open requires a retry rather than
silently switching to a different source or old built-in preset. Registered
metadata uses the exact profile, including unknown limits, instead of cached
or legacy values; every registered direct endpoint serves its own model ID
in all four Claude tiers.

## Defaults and retained presets

Generic launches bind only the managed source, transport and served identity,
plus explicitly supplied draft/projector and extra arguments. MLX-VLM uses
the existing public-ID-to-source adapter with `MLX_INHERIT_DEFAULTS=1`.
llama.cpp uses the existing compatibility adapter and omits forced context
flags, leaving the selected native build's context/fit behavior in control.
Splash uses local `--model-dir`. Runtime imports and resolution are offline;
missing required local files, including a draft required by a cached model,
fail instead of downloading them.

Sampling, cache, GPU placement and native context behavior therefore belong
to the chosen backend. Inheriting defaults does not mean automatic RAM fit:
MLX-VLM does not gain Splash's memory planner. Unknown context, output and
effort remain unspecified, with no guessed 1M or max-effort default. A synchronous launch
can read verified runtime capacity before starting the client. An interactive
generic launch with unknown context leaves Claude's own unknown-model window
unchanged; reading readiness later does not update that running client's
window in place.

Without an exact registry override, the existing tuned launchers and binary
forks stay intact. The inspected local presets include:

| Preset | Retained local configuration |
| --- | --- |
| Inkling MLX runtime 0.1.2 | BF16 KV, prefill 2048, DSpark block 6, APC 4 GiB. |
| Unbound llama.cpp runtime 0.1.9 | Stock llama.cpp b12823, 512K context, batch 512 / microbatch 128, Q8 KV and DFlash maximum 1. |
| Bonsai GGUF | Custom Prism binary, PQ2, 256K context and MTP 3. |

These are local preset provenance, not fresh backend-wide recommendations or
new speed results. Generic registration does not rewrite those configurations.
Ollama already discovers installed models: real Inkling IDs are allowed,
unknown IDs inherit native defaults, and exact Qwen/DeepSeek/Unbound presets
retain their tuning. Retired pseudo-MLX Ollama aliases remain rejected.

Interactive launches retain [early client entry](local-fast-entry.md); the
first request waits for verified readiness. `-p` / `--print` stays synchronous.
Use `CROUTER_LOCAL_WAIT_FOR_READY=1` for synchronous MLX-VLM, llama.cpp or Bonsai
entry, and `SPLASH_WAIT_FOR_READY=1` for Splash. Unknown client context stays
unspecified. Session ownership and last-lease cleanup still protect reused
services.

### Native runtime leases and recovery

Each registered model has a private, sealed runtime record in the configured
local-model state directory. A direct launcher parent owns the acquisition;
the launcher allocates its exact claim before starting the helper, so a
cancelled or truncated result does not lose the release credential. Healthy
sessions with the same sealed plan share the native process and (where
applicable) adapter; releasing one live lease does not stop the shared pair.

The ready receipt binds the selected canonical profile, exact owner/token,
native process birth and optional adapter birth to that durable record. Every
metadata HTTP request is attached only to an actual connected socket linked
to its registered process (Linux procfs or macOS system `lsof`); reporting a
PID/model over an unrelated listener is not ownership. A custom native binary
wrapper must preserve the actual registered process (for example, `exec`
the native server) rather than daemonize to an unrelated PID. A missing inspection
backend fails startup without starting new native work. Metadata retains the
1.5-second, 4-MiB per-response bounds and the existing startup deadline.

An interactive gate verifies its exact ready receipt before dispatch and
again after preparing the endpoint, and closes its own waiting or active
requests if that receipt is revoked. Sibling sessions stay independent. A
registry-owned MLX/OpenAI adapter also checks the sealed runtime generation,
a live lease and the exact connected native peer per inference. It does not
reuse unchecked/pool sockets or replay failures. Per-request proof establishes
process/socket ownership and the current durable lease; native model metadata
is checked on acquisition, reuse, release and synchronous handoff, not
re-polled for every inference. The private runtime record
uses a bounded 8-MiB checked regular-file snapshot; atomic sibling updates
remain valid while corrupt or substituted records fail closed.

`-p` and explicit synchronous entry retain the same native or adapter URL and
verify the committed receipt and both applicable endpoints before handoff.
A synchronous direct client has no private gate token: the shared adapter
checks a live runtime lease, not which sibling that client represents; a
direct native Splash client does not pass through crouter's interactive gate
after handoff. An already-running adapter from an earlier version still
supports safe exact-lease release, but cannot be reused for a new protected
lease until its prior sessions exit. A verified lease-free pair may be
restarted under the same registered profile; existing live sessions are not
stopped to upgrade it. Standalone legacy adapters are unchanged.

Model and sorted listener-port locks serialize lifecycle changes and prevent
two profiles from starting against the same not-yet-bound port. A registered
runtime with live leases retains its listener reservation even if one endpoint
exits. A new acquisition never silently replaces such a degraded runtime:
release the remaining sessions first, then retry. Independent port sets can
still start concurrently within the configured state directory. Unmanaged
listeners, mismatched source/adapter identity and unverifiable process births
are left untouched.

Last-lease cleanup records the draining phase before signalling either
process. If one endpoint has already exited, the surviving endpoint's
identity is verified before cleanup. Once shutdown is authorized, completed
steps are recorded; a retry of the exact release or the same model acquisition
can finish a partially completed drain even after its HTTP listener closes.
The graceful termination limit remains 100 polls at 100 ms per process; no
forced kill is added. A crashed helper's lock is reclaimable only when its
record explicitly confirms that all started children were registered.
An interruption inside the spawn/registration interval, an older unverifiable
lock, or damaged registry state is intentionally left for inspection rather
than guessing ownership. Startup failures keep the private claim and logs;
do not delete a registry lock or signal a process based only on a port.

The lifecycle module does not read or store inference bodies.
Backend/adapter stderr logs are retained for diagnostics; this does not
guarantee that every native error log is free of prompt content. Registration
and offline tests do not prove model compatibility,
quality, live usage ingestion or performance; no fresh model-load or speed
claim is implied here.
