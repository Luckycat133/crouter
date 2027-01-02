# Provider and proxy contracts

Read when changing provider declarations, credential resolution, launch isolation or proxy behavior. User-facing commands and provider catalogs live in [README.md](../README.md); audited vendor claims live in [provider-audit.md](provider-audit.md).

## Provider declarations

`bin/crouter` locates the repository through symlinks with `CDPATH=` cleared, then loads local `config.sh` and `providers/<name>.sh`. Preserve declarative provider configuration:

- `BASE_URL`, `MODEL`, `MODEL_OPUS`, `MODEL_SONNET`, `MODEL_HAIKU`, `MODEL_SUBAGENT` define endpoints and model aliases. `EFFORT` passes through as Claude Code `--effort`.
- `MODEL_ID_ALIASES` accepts space-separated `alias=id` entries. Put aliases containing spaces in `MODEL_LABEL_ALIASES`, one exact `label=id` entry per line. The launcher validates the resolved ID and rejects `MODEL_BLOCKED_IDS` before writing state or running startup hooks.
- `MODEL_EFFORT_OVERRIDES` lists exact `id=effort` entries that apply when saving or launching a model. `MODEL_SELF_ROUTE_MODELS` maps every tier to the selected ID for the listed models, or for every model when the field is exactly `*`.
- `MODEL_ENDPOINT_OVERRIDES` binds exact advertised model IDs to separate native URLs in unified routes. It is restricted to unauthenticated providers with credential-free HTTP loopback URLs; it does not run startup hooks or provide a protocol adapter.
- `CONTEXT_TOKENS`, `MAX_OUTPUT_TOKENS` and `AUTO_COMPACT_TOKENS` separately set the Claude Code context, output and compaction limits. Omit unknown limits. Keep declared limits scoped to their model.
- `AUTH_MODE` supports `keychain`, `env`, `command`, `static`, `none`, `keypool`, `surfaces`, and `native`. `AUTH_REFERENCE` identifies a Keychain service, environment variable or command. `AUTH_KEYCHAIN_FALLBACK` is used only if an `env` credential is unset.
- Explicit `surfaces` bind `PLAN_URL`, `PLAN_AUTH_TYPE`, `PLAN_KEY_ENV`, `PLAN_KEYS`, `PLAN_MODEL*` and their `API_*` counterparts. Prefer plan candidates before API candidates; never cross-multiply keys and URLs.
- Legacy/custom dual-source fields remain compatible: `DEFAULT_URL`, `DEFAULT_AUTH_TYPE`, `DEFAULT_TOKEN_ENV`, `DEFAULT_TOKEN_ENV_FALLBACK`, plus `API_URL`, `API_AUTH_TYPE`, `API_KEY_ENV`, `API_KEY_REF`. Legacy key management also retains `AUTH_KEYS` / `PLUS_KEYS`.
- Native backends use `NATIVE_BACKEND`, `EXTRA_ENV` and an explicit `PASSTHROUGH_ENV` allowlist. Session assets use `ASSET_PROFILE` and plan/API-specific plugin directories. Lifecycle fields are `PRE_START`, `POST_STOP` and `HEALTH_CHECK_URL`.

## Credential and session ownership

`lib/auth.sh` and `lib/key-mgmt.sh` resolve credentials without printing secrets. User-added Keychain service references belong in mode-600 `.state/keypools/<provider>.tsv`, not provider source. `lib/launch.sh` injects only the matching auth shape into the isolated environment. Any nonempty `KEYPOOL_URL` means the local proxy owns upstream auth.

Key management captures resolved declarations before the registry merge, not a
second parser of the provider's quoting or shell expressions. The shared
`credential-registry.js` reader accepts complete final TSV rows with or without
an ending newline, rejects malformed/linked files and cross-surface duplicate
bindings, and is also used by migration validation. `credential-manager.js`
serializes name allocation and the full native/metadata change under the
checkout's private writer lock. It rechecks the selected source, rejects
foreign registry/known declared service bindings and unknown existing native
items, stages bounded mode-600 metadata, verifies native secret and metadata
readback and reverses only its own installed bytes on failure. A failed native
command is an attempted mutation, not proof that no credential changed.
Migration export/verify consume a checked capture of bounded file identities,
private environment/portable stores, provider inventory and selected state;
when private credential state exists they share the checkout's writer lock.
Import retains that lock, stages files in their destination filesystem and
verifies an exclusive encrypted preimage backup before native mutations.
`migration-transaction.js` checks destination preimages after confirmation,
requires exact installed inode/content/mode (including a deletion's absent
postcondition), and performs final readback across the whole transaction.
The parent confirmation signal guard stays installed until both writer
locks retire; a cancelled prompt cannot leave an interrupted writer merely
because its child exits before the terminal signal is dispatched. Export
and verify also retain the signal guard until the read lock retires and
check cancellation before publishing an archive or an all-match result.
Native writes retain their observed result even when the writer reports
failure; compensation only replaces that result, not a subsequent unrelated
value. Files likewise compensate only their published identity. The imported
environment metadata and canonical loader form one compared pair; unrelated
destination entries and foreign registry bindings are not silently replaced.
An interrupted writer or unverifiable compensation leaves the locks and
backup intact for explicit recovery; unrelated checkouts, external credential
managers and non-cooperative editors are outside this cooperative lock. Foreign provider declarations are inventoried
statically without executing other providers; the selected provider's actual
resolved declarations remain authoritative.

Credential lookup distinguishes absent from inaccessible/corrupt. The normal
launcher, directory and unified-route consumers do not reinterpret a denied or
invalid credential as an empty optional slot. Pool transport validates a single
HTTP token before joining references and never splits Unicode whitespace into
additional candidates. Presence-only views remain metadata-only; an unavailable
credential is not evidence of a missing or expired entitlement.


`lib/assets.sh` allocates a private mode-700 session directory and
`provider-assets.js` exclusively creates the mode-600 MCP file in the
verified directory. Renderer input is data, with bounded profile size, known
credential shapes and vendor endpoint rules. Linked or pre-existing output
paths are never truncated. Cleanup compares the directory and published file
identities, removes only the owned path, and never recursively removes an
unexpected replacement. Duplicate declared plugin paths are deduplicated;
spaces, brackets and wildcard characters in paths are literal. A plan/API
reference without its declared endpoint is neither resolved nor exposed as a
session asset. AIHubMix is API-only; local plan skills retain the matching
resolved plan token. Preserve the strict-profile default and explicit
`--mcp-config` override; a strict flag alone is not a replacement config.
Do not install these assets globally.

`lib/launch.sh` assembles a single source-prioritized environment and actual
Claude argv. Sealed endpoint/auth/model/tier/window/backend fields are not
overridden by `EXTRA_ENV`, asset data, or `PASSTHROUGH_ENV`. Explicit native
deployment tier pins remain allowed in their native backend. A provider's
empty unused API-key placeholder remains supported, but cannot erase a
resolved real/keypool credential. Managed skill credentials win over generic
extra values; unsafe loader/OAuth and terminal keys cannot enter via a
passthrough name. Literal multi-line native values are preserved; malformed
environment diagnostics never print raw values. The clean `env -i` child
receives the validated assignments through `launch-env.sh`'s private framed
data pipe, not an external process's argv or evaluated shell source. Its
original stdin is then restored before exec, and the real Claude process is
still the launcher's tracked child. The dispatcher forwards `--` and the
launcher considers only options before it when adding defaults. Owned
runtime proxy/asset state is initialized per invocation, including `all`,
which cannot inherit a provider's private skills or credential environment.
Normal exit, TERM, INT and HUP converge on the owned cleanup path; additional
terminal signals cannot interrupt a cleanup already in progress, and a refused
unsafe POST_STOP cannot abort the remaining owned cleanup. Explicit
native `crouter claude` login remains a transparent independent command.

## Installation, executable identity and configuration

`install.sh` and uninstall use the shell-only `install-state.sh` transaction
in the physically resolved installation directory. The private
`.crouter-install.lock` serializes cooperating installers/uninstallers and
holds the previous shortcut and installer record until the new exact
publication has been read back. The regular, mode-600
`.crouter-install-owner` records the installed symlink inode and raw target.
A valid live crouter checkout may be reinstalled; a dangling link is only
repairable when that previous record still binds the unchanged symlink.
Foreign paths or unknown records are not claimed as installer data.

New config bytes are staged under a private checkout directory, then
published without replacing a present config. Existing trusted config is
preserved byte-for-byte and is never sourced by the installer. Publication,
permission adjustment and retirement are tracked by inode; a reported move
failure after the target was installed still compensates verified owned
changes. TERM/INT/HUP are deferred through the current mutation/readback
before rollback. On uncertain compensation, preserve the exact old files and
lock rather than remove another writer's replacement. Abrupt termination
and non-cooperative concurrent edits may require manual reconciliation;
there is no promise of transactional filesystem isolation from other tools.

Uninstall retires only a shortcut resolving to the current checkout and
its exact matching ownership record. Explicit installation location and an
actually invoked shortcut are usable without evaluating a user config.
The direct-checkout default/configured-location compatibility path checks
the config before reading it as shell code. Neither the installer nor
uninstall accesses Keychain, starts a native model, or changes saved models.

`path-identity.sh` bounds executable symlink resolution, rejects directories
and crouter copies/hardlinks as native binaries, and keeps native argv.
`config-load.sh` validates the migration environment and user config as a
pair before any source evaluation, checks owner, permissions, file type and
the identity of the opened file descriptor, and propagates source failure.
A checked file is still trusted local shell code, not sandboxed input.
The direct native Claude command selects the real binary from config in a
subshell; the executed native CLI keeps the original caller's auth and
environment instead of inheriting router configuration exports.

## Interactive selection and terminal ownership

`lib/model-picker.js` owns model/source and line-menu input. Bracketed paste
is text, not Enter, Ctrl-S, favorite, source-switch or billing confirmation.
Search text and redraws are bounded, UTF-8/grapheme input and narrow terminal
cells are preserved, and EOF, close, exceptional rendering and signals release
input listeners, raw mode, bracketed paste, cursor and alternate screen.
A directly signalled `--browse` dispatcher cancels and reaps its own catalog
reader from a private bounded model-ID result directory before continuing or
exiting; it never invokes startup on a cancelled result.

The home parses one bounded schema-1 inventory, rejects ambiguous provider/model
identities, and offers retry on unreadable results. `interactive-child.js`
uses a dedicated process group only for captured read-only inventory work,
with an aggregate byte/time limit and cooperative cancellation; inherited
interactive launches retain their terminal and normal provider cleanup.
The home re-reads paid fallback before each new operation, and Continue uses
the exact displayed target/model snapshot or refreshes when it has changed.
A signalled child is a nonzero operation, not a successful launch.

The retired checkout-only `bin/openrouter-models` forwards to the canonical
catalog command and planner, with the current provider's binding and blocked
models. An existing raw legacy cache is accepted only as a bounded, labeled
stale directory hint for the unchanged official public binding, before any
canonical cache exists; it is never published as scoped data or used for
saved context/output limits. Force refresh always uses canonical transport.

## Persistent model and target state

`state-schema.js` defines the bounded, model-bound data formats and
`state-store.js` owns the common user-state publication lock. The schema-1
`selection-<provider>.json` record is authoritative when present; its provider,
model and numeric limits must validate. Legacy model/context files are read
only for a record that has never been saved in the versioned format. A
remembered model is resolved with a revision, and planning checks that same
revision before applying its limits. A browse's automatic write-back guard is
captured before the picker starts; an explicit later save therefore wins.
Interactive explicit saves also carry the shown provider selection revision
through the canonical planner and the locked state commit. A conflict is
reported as a rejected save, not a successful application. Normal browse
launches remain bound to their explicitly selected model even when a newer
default prevents their optional automatic write-back.

The global lock covers default selection, model/context/record publication,
favorites, recent records and paid-fallback preferences. Node writers stage the
new bytes and a bounded journal inside that private lock before publishing.
Failures reverse only verified installed changes, including a rename that
reported failure after installing the target. While a writer holds the lock,
readers never consume a partial state. `crouter state recover` is an explicit
data-only recovery: it refuses live/unverified owners or unrelated file edits,
restores the known preimage of an interrupted Node transaction, and retires only
its verified lock. Recovery of an interrupted billing-preference write always
disables paid fallback until the user authorizes it again. The POSIX compatibility target route uses the same lock and
can run without Node; interrupted shell or migration operations require their
own manual reconciliation. Older lock markers remain respected. External
non-cooperative writers are not promised distributed atomicity.

Migration exports coherent provider selection records and their local limits;
legacy archives synthesize an authoritative model record and clear stale
unknown-cap mirrors. Migration acquires the shared user-state lock when
replacing selections and verifies the imported record as well as mirrors.
Migration captures the user-state revision across the entire export and
verification, including external credential reads. An uncertain cross-file
compensation leaves both recovery barriers; the ordinary Node state-journal
recovery cannot decide a migration rollback. It never transfers the home's paid-fallback approval. Every newly started home
child reads the current persisted preference, not an earlier menu snapshot.

`MODEL_SETUP` resolves model-specific service, endpoint, effort, and asset choices without I/O. `bin/crouter` seals model identity, tiers, limits and asset requirements before obtaining credentials. `--plan` prints a redacted view of the same launch configuration.

`PRE_START` may start and health-check the planned service. A compatible relay can be reused. An incompatible Ollama relay produces a diagnostic and stays running. `POST_STOP` stops only resources owned by the session.

A native startup hook may return `RUNTIME_CONTEXT_TOKENS` for the direct Claude
client after the planned backend is ready. `lib/launch.sh` validates a positive
integer no larger than the sealed planned context and injects that value into
the client environment. The actual window also supplies the default
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`; an explicit smaller `AUTO_COMPACT_TOKENS`
is preserved, while one exceeding the runtime window rejects launch and
runs session cleanup. It does not change the saved plan or set the backend
context; provider loading resets the runtime field between sessions.
Interactive Splash launches are the explicit exception to the ready-before-
client ordering: `RUNTIME_CONTEXT_TOKENS` can carry the sealed provisional
ceiling while the per-session gate's `frontend.json` records
`context_pending: true`. It becomes a usable backend capacity only after
native verification and the gate's capacity check. `-p` / `--print` retains
the synchronous actual-context path described above.

## Generic local model registry

`lib/local-model-profiles.js` reads schema-1 `models` entries from
`CROUTER_LOCAL_MODELS_FILE` or
`${XDG_CONFIG_HOME:-$HOME/.config}/crouter/local-models.json`. The registry is
local configuration, not a discovery download or a model installer. It merges
with built-in catalogs and binds each exact provider/ID to its own sealed
source, backend, executable, ports and optional limits. A matching registry
entry explicitly takes precedence over the built-in preset for future
launches; absence of that entry preserves the original launcher and tuning.
`--replace` is required to replace an existing registry entry.
`local-profile-store.js` owns bounded descriptor reads, complete private
writer lock/stage publication, preimage identity/mode, physical path and
source rechecks across commit, verified publication,
and ownership-aware compensation. A damaged or interrupted registry lock
is a recovery barrier for readers as well as writers. The configured parent
directory can be an intentional alias, but the final registry cannot be a
linked file. Local model asset paths remain independently realpathed.
Public metadata reads neither real weights nor credentials and carries a
small checked registry revision, not the full profile array in process
environment. Registry IDs stay out of exported legacy alias variables even
if the caller inherited those export attributes. The same revision binds multi-provider local JSON, home
inventory, model picker/apply-only, unified route construction and direct
resolution; a changed revision stops the affected operation before startup
instead of mixing the old directory with a replacement profile. Explicit
registered IDs override legacy context/effort, endpoint and retired-ID
rules; the registered endpoint owns every direct client tier. Exact
registered IDs resolve before legacy aliases; registering Splash `inkling`
explicitly therefore overrides alias interpretation for that selection. IDs
cannot begin with `-` or contain empty/dot path segments. For generic Splash
names needing normalization, private hashed engine IDs and official served-name
aliases preserve the public name, including `@`, brackets or nested slashes.
Built-in identity mappings remain unchanged.

Generic backends are MLX-VLM, llama.cpp and Splash; Bonsai selects one of the
first two as a family profile. This does not implement MLX-LM. Managed
arguments bind local source, loopback ports and served identity, plus optional
local draft/projector. Extra arguments cannot replace managed transport,
source, model identity or credentials. MLX-VLM uses the existing adapter to
map the public ID to the source and inherits defaults. llama.cpp also uses
the existing compatibility adapter and omits forced context flags. Splash
uses a local `--model-dir`. Backend imports and model resolution stay offline;
missing required local assets fail rather than triggering downloads. MLX-VLM
accepts a Python interpreter, not a binary override or separate GGUF projector;
llama.cpp/Splash accept a binary, not a Python override. A llama.cpp draft
requires an explicit installed-backend speculation policy. The lifecycle module
does not read/store inference bodies; retained backend/adapter stderr logs are
not guaranteed to be free of native error content.

Unspecified context, output and effort remain unknown, with no guessed 1M
window or max effort. Synchronous launch can consume actual context before
starting Claude. Early interactive launch with unknown context leaves Claude's
own unknown-model window unchanged; readiness does not dynamically update an
already running client's window. Early interactive entry and synchronous
print/override behavior apply to registry launches.
Registered endpoints appear in unified route metadata, but `all` still does
not acquire leases or cold-start models. Distinct concurrent profiles need
distinct listener ports. `local-model-runtime.js` owns process startup and
native/adapter health verification through `local-runtime-endpoint.js` and the
shared exact TCP peer proof in `local-endpoint.js`; `local-runtime-registry.js` owns sealed
lease records, process-birth checks, sorted per-port lifecycle locks and the
durable drain transition. A registered startup claim precedes result
publication. `local-runtime-lease.js` verifies immutable process-pair receipts
and exact live owners independently of sibling updates. The registered adapter
checks its generation and a live lease before each native HTTP attachment;
interactive gates also verify and monitor their own exact receipt. A degraded endpoint does not transfer the other sessions' live
leases or their reserved ports to a replacement process. Known drain progress
survives helper exit; lock recovery is deliberately disabled while a newly
spawned child's exact birth has not yet been recorded. The prior startup and
graceful termination limits are unchanged. See [generic local models](generic-local-models.md).

## Interactive local startup ordering

Direct interactive `mlx-vlm`, `llama-cpp`, `bonsai` and `songe` launches use the same
session wait transport as the Splash early-entry path, with a provider worker
instead of Splash lease acquisition. The launcher seals the selected plan
first. Its owned background worker invokes the original provider start hook
and keeps that hook's native identity, context allocation, adapter health and
source checks. Claude Code opens against an ephemeral HTTP loopback frontend
while those checks and loading continue. Configured native/adapter ports
stay unchanged behind it; Songe instead publishes its verified worker-selected
private adapter endpoint.

The gate forwards a request only after the worker reports full readiness. It
passes the existing Anthropic-facing bodies and streams unchanged, adds no
request replay, and does not replace the providers' existing protocol adapter.
`lib/wait-gate-transport.js` owns the shared 64 live slots (waiting,
verifying and active), a single deferred admission and request-scoped native
transport. Readiness and publication are separate; each pending entry gets an
I/O turn and a cancelable exact process-identity check before native dispatch.
A late verifier result cannot revive a canceled or invalidated entry. Socket
terminal observation is shared by pipelined scopes and normal upload/response
completion is not cancellation. Cleanup preserves concurrent requests, does
not replay a committed response, and closes an unfinished upload after an
early native response. The gate cannot infer a disconnect that the transport
has yet to report (for example behind upload backpressure).
An early startup failure aborts frontend publication, a later failure returns
503, and loss of the verified worker after readiness invalidates dispatch even
if the old backend port remains open. Registered-model, built-in native preset and Songe gates additionally
reject replacement listeners before sending input and cancel only their own
pending/active requests on lease or generation loss (presets do not acquire
registered runtime leases). Synchronous direct URLs
retain verified handoff rather than pretending to offer the gate’s exact
per-session monitoring.
A loading/error state is not proof of successful model inference. The actual
session parent atomically registers its worker and gate children with birth
stamps; the gate waits for its own exact child registration and validates
the worker record and caller parent before publishing exclusive ownership.
A duplicate/foreign gate that never claims ownership cannot clean another
worker or lease. Cancellation is recorded before signalling, and the parent can reap both
verified children independently of the gate's owner record or graceful exit.
The worker owns its provider stop hook, so exit stops the session's gate and
worker and runs the same cleanup contract: only session-started resources are stopped;
compatible services reused without ownership remain running. Existing client
sessions are not modified.

`-p` / `--print` keeps the original synchronous start-before-client path.
`CROUTER_LOCAL_WAIT_FOR_READY=1` selects that path for interactive launches of
these providers. Help, version, catalog, `--plan` and `--apply-only` do
not load a backend. This ordering change preserves declared client limits and
backend inference defaults; it does not add Splash's provisional-context
mechanism to these providers. Ollama keeps its current service/relay checks
and native lazy loading. Splash retains its separate
`SPLASH_WAIT_FOR_READY=1` override and verified-context contract.

See [local startup behavior](local-fast-entry.md). Offline worker/gate tests
must be reported separately from real model-loading or interactive UI timing.

## Directory scope

Directory snapshots bind a provider, canonical directory URLs, the inference
endpoint and the billing surface to a credential digest for account-only
catalogs. Model picking, launch limits, home inventory and unified listings
use `lib/catalog.js`. `catalog-scope.js` validates the non-secret binding
before an explicit directory operation may resolve a credential. A directory
URL is not itself authorization to use an inference credential on that
origin: default to the inference origin; an explicit trusted
`MODELS_AUTH_ORIGIN` is required for intentional separate-origin auth. The
POSIX dispatcher seals the provider and ignores ambient internal origin or
account-live flag overrides. Public GETs never attach a provider key.

`catalog-transport.js` owns the GET, cancellation, retry and pagination
lifecycle. The ordinary catalog retains the 12-second total and eight-second
per-attempt limits, at most three attempts per page and ten pages. It also
bounds cumulative response bytes (including interrupted retry attempts) and
normalized cache bytes to 8 MiB, reuses only the sealed URL with a validated
non-repeating `after_id`, and rejects non-boolean pagination flags. All
terminal failures destroy their own transport and cancel timers/listeners.
`catalog-models.js` bounds the row count, normalizes typed metadata, excludes
explicitly unavailable/non-chat identities, intersects known duplicate
limits and treats contradictory duplicate pricing as unknown. Cache and
remote normalization share the same collector. Its pricing projection
compares decimal evidence without losing precision through binary rounding,
requires all documented price bands to be known and zero before labeling
a model free, and retains non-flat pricing as a labeled base-rate hint.
The picker and CLI free filter consume this same projection; no price
label is authority to change a billing route.

`catalog-cache.js` reads bounded regular files by verified descriptor, refuses
linked destinations, serializes short publication claims and leaves a newer
finished snapshot intact when an older request completes later. The derived
cache writer waits only briefly for an active claim, never displaces a live
owner and can retire a verified dead one. A failed refresh preserves the last
usable exact-scope bytes. An explicit 401/403 publishes a bounded scope/timestamp
rejection marker so even a younger-than-TTL cache is stale for passive readers;
a newer successful snapshot supersedes an older rejection. Stale same-scope
rows remain available for offline browsing with a stale label. Account-live
providers never consume ordinary disk snapshots, including during no-network
planning; they retain their existing one-GET seven-second local policy and
cannot publish a partial or contradictory account directory.

The home and plan can verify public or environment-bound snapshots without
decrypting Keychain. Account-scoped pooled references require matching
active candidates; an unverified additional Keychain item is not assumed to
be the same account. Directory metadata is not reused for a logical tier
mapped to a different upstream ID or another exact local endpoint. The
unified gateway compares scope with its resolved candidates. Matching public
single-auth or no-auth routes may advertise catalog-only entries; a public
listing does not automatically expand a distinct Token Plan/API surface.
Declared model limits and the selected model are saved independently of
catalog freshness, including the standalone legacy picker.

## Proxies and routing

`bin/keypool-proxy` accepts candidate records `{url,type,token,model_map,label}`. Managed instances require a random session token. Candidates rotate on 401/402/403/429 or connection failure, with cross-request cooldown honoring longer `Retry-After` values. Both proxies admit only candidates whose cooldown has expired at the start of a request. If none are eligible, the proxy returns a local HTTP 503 with the earliest remaining cooldown in `Retry-After` (rounded up to seconds), without dispatching upstream. A later failure cannot shorten a cooldown; an older in-flight success cannot clear a newer rejection. Preserve endpoint/header/model ownership through failover.

`bin/gateway` serves `/v1/models` and routes authenticated `/v1/messages` by the first `<provider>/` model segment. Routes contain `prefix`, `auth_mode`, `candidates[]` and `models`. Default selection prefers configured Anthropic API, then credentialed remote routes, then unprobed local routes. `lib/proxy-common.js`, `route-build.js` and `provider-assets.js` hold shared primitives and JSON construction.

The unified gateway resolves one actual transport target, model mapping and
candidate cooldown per attempt. A configured exact model endpoint takes
precedence over the implicit base; the HTTP request and any raw peer proof
must use that same target. Literal advertised model IDs such as `constructor`
are ordinary own keys in an endpoint Map, not permission to fall through to
another model. IPv6 loopback URLs retain normal bracketed URL metadata but
use an unbracketed socket hostname. Authentication and authorized fallback
mappings remain bound to their candidates.

Bonsai's implicit 2.5 preset uses port 11439. Registered or explicitly
configured exact local endpoints retain precedence; a different endpoint
never borrows the implicit base socket's ownership proof, while an alias of
the same guarded socket retains that check. Explicit URL/auth bindings are
unchanged. The unified command does not start local model services or
invent private runtime leases for external endpoints.

For the implicit guarded socket, `gateway-local-peer.js` proves the actual
connected reverse loopback tuple and current OS user before attaching an
HTTP writer. It inspects each new socket with fresh `lsof` evidence, never a
cached port transcript. The original four simultaneous inspectors and two
500-ms probes / 25-ms retry are retained; up to 64 live verification
admissions include queue residence and raw dial in the existing 1025-ms
proof budget. Waiting clients open no native socket. Cancellation or timeout
stops only the owned inspection subprocess and retains its physical permit
until actual close; a late socket is destroyed. Missing PATH discovery can
use system `lsof`, but a failed or ambiguous inspection sends no HTTP. This
is current-user ownership for an external endpoint, not a private process
birth/lease claim. The direct Bonsai 2.5 launcher uses the retained preset
lifecycle described below.

`crouter all` switches model traffic only and defaults to a strict empty MCP profile. Native Claude login, Bedrock/Vertex/Foundry and provider session assets require direct launches. `all --check` checks configured structure and credential discovery; it neither proves live entitlement nor starts local providers.

If the final allowed candidate returns HTTP 401/402/403/429, the unified gateway
forwards that response's status, body and headers (including `Retry-After`)
unchanged. Earlier rejected candidates still fail over before any response is
committed to the client. If the final attempt instead fails at the transport
layer without an HTTP response, a local 502 remains appropriate; earlier
discarded errors are not replayed. Existing gateway processes must be recreated
to load updated code.

The gateway, direct keypool proxy, MLX adapter and Ollama heartbeat relay share a request scope and upstream-body pump in `lib/proxy-lifecycle.js`, exported through `lib/proxy-common.js`. A pressured downstream pauses upstream reads and resumes on drain; a terminal outcome or cancellation detaches the data/drain/error listeners and releases that request's transport. Heartbeats do not accumulate while the writable is pressured; Ollama additionally inserts comments only between complete raw SSE frames. A normal completed request upload is not a cancellation. Each scope reconciles terminal request/response/socket flags before further work; pipelined scopes share one socket observer and release their own upstream transport exactly once. No committed answer or error is replayed or mixed with another candidate. The gateway disposes of rejected intermediate responses before retry/failover. The direct keypool still drains short intermediate auth/quota errors without buffering, up to 64 KiB or one second, then closes that response and rotates. Cancellation during the drain prevents rotation. Final gateway/keypool responses preserve upstream status, headers and body, without a diagnostic collection cap or synthetic terminal event.

Request bodies buffered for routing or translation (gateway, keypool, MLX and Ollama) use the same 16 MiB byte ceiling and incremental pages. Over-limit uploads receive a real HTTP 413 before forwarding. A premature readable close is not a complete body even if HTTP framing has completed. MLX non-streaming JSON completion bodies have a separate 16 MiB ceiling. Local native wait gates continue to pipe their native body and response bytes without translating or collecting them.

The two heartbeat adapters share a bounded SSE/non-SSE body reader. Classification uses the bytes, not the Content-Type label, and recognizes actual event fields or comments; valid mislabeled streams still work. A non-SSE diagnostic (JSON errors, malformed or wrong-protocol responses) produces one terminal SSE error without inventing a model message or splicing raw body text into an event. Actual HTTP errors handled by the adapters preserve the known status, type, complete diagnostic and Retry-After when headers have not already been committed. Both actual and embedded diagnostics are limited to 1 MiB and, once an error or non-event diagnostic has started, five seconds; overflowing or stalled diagnostics release their upstream. Silence during normal generation and a plausible split SSE prefix are not subject to that diagnostic deadline. With heartbeat HTTP 200 already committed, a logical status is represented in the error event; HTTP status and Retry-After cannot be retroactively changed. Valid native SSE bytes and ordinary non-streaming Ollama responses still pass through unchanged. Native terminal events remain the upstream's responsibility.

Both local adapters use exact Messages operation matching in
`local-message-protocol.js` (including query strings). The OpenAI Chat
Completions adapter supports `POST /v1/messages`, not token counting:
`/v1/messages/count_tokens` and other unsupported operations return 404
without dispatching inference. Ollama retains native token counting and other
operations; it normalizes only Messages and count requests, starts an SSE
heartbeat only for streaming generation, and preserves malformed native
payloads for native validation rather than inventing a valid request.
The MLX model policy is a listener configuration snapshot. A variable-model
deployment reports the selected public model; a pinned upstream path remains
a deployment alias for the configured public identity.

`anthropic-openai-request.js` converts Anthropic history as a sequence.
Explicit system text and folded system turns survive the conversion.
A tool result must bind to one pending call from its assistant batch, and
all calls must be resolved before a new instruction; resolved IDs may recur
in distinct earlier batches. Failed results keep their error status in
the model-visible text. Tool-result media remains a following user message
after the entire tool batch for local vision compatibility. Unsupported
roles, content, tool declarations, or unbound tool choices fail before any
upstream request; opaque redacted thinking is not exposed as plaintext.
The image RGB budget continues to favor recent images, including tool-result
media. Equivalent base64, percent-encoded and URI-escaped base64
presentations use the same bounded 64 KiB decoded image header. Dimensions
come from PNG/JPEG/GIF/WebP headers rather than MIME labels; the original
URL is not rewritten. Exact RGB estimates are charged for each fitting
image occurrence, newest first. Unknown dimensions retain the existing
decoded-byte/fixed fallback estimate and are not a guarantee of actual
decoded memory. Only a configured zero disables the budget.

MLX/OpenAI JSON and SSE translation share completion and tool-batch
validation in `anthropic-openai-response.js` and
`anthropic-openai-tools.js`. One compatible completion choice is expected;
unsupported finish reasons, contradictory tool identities, post-finish
generation and invalid token measurements are errors, not `end_turn`.
Partial usage reports merge by field rather than erasing prior measurements.
A reported total and one known side reconstruct the other side; a later
cumulative update cannot reuse an already superseded total. Contradictory
terminal totals and unsafe aggregate integers are not published as usage.
Reported cached tokens remain a subset of prompt tokens, and reasoning
tokens a subset of completion tokens (never added a second time). Truly
unavailable metrics retain the existing zero-valued compatibility fields;
the streaming start event is not delayed to await end-of-stream usage.
Both transports bound a tool batch to 1,024 calls and 16 MiB of ID/name/
argument bytes; streaming fragments coalesce at explicit or unambiguous
indices. Missing engine IDs get unique response-local identifiers, never
reused block-index names. Completed tools require JSON-object arguments
with representable numbers; empty/omitted arguments remain compatible for
parameterless tools. Non-finite or unsafe integer tool data is rejected
rather than silently rounded. Explicit tool sets, named/required/none
choices, and single-call requests are checked again at output commit;
legacy requests omitting tool declarations keep their previous compatibility.
An invalid or over-limit batch returns JSON 502 or one terminal SSE error
without exposing a tool-use block from that failed batch. Explicit token-limit
termination remains `max_tokens` with incomplete arguments represented by
empty input and incomplete identities omitted. Valid argument fragments
and tool ordering are retained.

Incremental SSE parsing still retains at most a 16 MiB event frame, accepts
split UTF-8/CRLF and legacy batched JSON data lines, and cannot replay a packet
after a consumer failure. `[DONE]` ends generation promptly even if the
upstream transport remains open; without the sentinel, only a validated
finish reason permits success. The loop guard compares only adjacent,
single-call/single-result turns with the exact tool arguments, result and
error state. Parallel batches, stale cross-turn references, new instructions
and media do not establish a loop. Its three-turn nudge copies only the
changed result (preserving text-block metadata), and its five-turn local
stop and opt-out remain unchanged.

## Model context metadata

`bin/gateway` annotates `GET /v1/models` rows with `context_length` and
`max_input_tokens` (an Anthropic-compatible alias of the same input-side
bound), plus `max_output_tokens`, only when the route's model metadata holds
a known, valid limit for that exact model — e.g. 1,048,576 or 262,144
tokens. Unknown limits are omitted rather than guessed. Metadata is scoped
per provider, endpoint, origin, surface and credential digest: a stale cache
or another account's directory can never leak into this route's models.

`lib/route-build.js` assembles the metadata from directory catalog metadata,
account-live catalog metadata, and declared limits
(`CONTEXT_TOKENS`, `MAX_OUTPUT_TOKENS`, `MODEL_CONTEXT_OVERRIDES`). For each
exact model the effective context/output bound is the smaller of the declared
limit and the catalog value — declaration and directory intersect at the
minimum, and neither side is treated as statically dominant. The primary
model's declared output cap is applied when set.
`lib/unified.sh` forwards those declared limits into unified gateway route
construction but still sets no global 1M window, so `crouter all` exposes
per-model metadata without forcing every model to a 1M context window.

Claude Code 2.1.316 gateway discovery reads only `id`, `display_name` and
`description`; the extra context fields do not change any model's window in
Claude Code. They are intended for HAPI and other integration consumers.
Per-provider `MAX_CONTEXT` environment variables continue to apply as before;
do not claim `crouter all` natively applies per-model windows.

## Native oMLX and telemetry

The oMLX provider uses its native Anthropic Messages endpoint. Its declaration,
ordinary/local directories, doctor, direct launch and unified route require
the same exact credential-free HTTP `127.0.0.1` origin with an explicit port.
`omlx-models.js` shares the native model row parser across consumers. Duplicate
valid numeric bounds keep the tightest known value; an explicit unavailable
representation suppresses that identity. Unknown, malformed or unrelated
metadata never becomes an invented one-token limit. A launch requires the
selected model in the actual native directory and the same healthy service PID
before and after that bounded read. The existing 180-second default startup
timeout is one monotonic elapsed budget, including probes and loading waits;
a stalled, occupied or foreign endpoint is not proof that starting another
server is safe.

Explicit auto-start owns a private foreground child. A gated registration
records its parent and birth before executing the configured command/plist;
health from a foreign process never establishes ownership. The exact per-port
private reservation under the user's crouter runtime state prevents concurrent
direct starts or reuse of a session-owned engine, and unified requests check
that reservation before each attempt. Multiple independent sessions can share
a separately started persistent external oMLX instance; a crouter-owned child
is not such a service. Interrupted/unverified ownership is a recovery barrier,
not permission to signal another process. Cleanup verifies the exact registered
child (and its observed descendant when applicable); it retires only its
reservation and known private files, preserving failed diagnostics. Stop the
producer before the optional recorder and backfill its closed log through the
same ledger before retiring a successful session.

The Python telemetry command keeps the native Apple IOReport/SMC hardware
interface independent of the logfile, attribution, storage and report layers.
The no-hardware mode records synthetic log metrics without probing hardware.
`omlx_metrics.py` joins cache/MoE records by request ID and compatible output
window, and MTP start/end by UID with compatible output counts. The completion
log lacks a direct request ID; indistinguishable candidates stay unidentified
rather than borrowing another request's measurements. Unknown cache/phase
values remain null. Historical local log timestamps use the offset on their
actual date; reported-rate timing estimates are labeled separately from a
matched MTP interval.

`omlx_log_tail.py` retains incomplete lines until complete, drains rotated
descriptors and detects copytruncate. Physical file identity plus completion
offset/content separates distinct events and deduplicates rereads of the same
physical log (including renames). `omlx_metrics_store.py` treats committed
JSONL rows as the durable source of truth, not the legacy bounded seen-ID
sidecar. Concurrent recorders/ingest hold a private writer lock, incrementally
scan committed rows, and retain interrupted tail bytes as recovery files before
continuing. Hardware samples merge disk and recent memory without counting the
same point twice. Power averages are time-weighted over observed, bounded-gap
intervals. Coverage is explicit; incomplete windows never produce extrapolated
joules or borrow an entire-request average for an unknown decode phase.
Joules and J/token describe the observed **system window**, not causal energy
exclusive to one request during concurrent inference. The summary sorts by
event time and skips malformed records; CSV export uses a private staged file.

## Ollama transport

Current model defaults, effort and per-model window caps are defined in `providers/ollama.sh`; read that file instead of copying a dated model catalog into instructions. The session-owned relay in `lib/ollama-heartbeat-proxy.mjs` listens on port 11435 and sends transport-only SSE comments every 60 seconds during upstream silence when at a confirmed SSE frame boundary. During a partial upstream event or ambiguous trailing CR it suspends comments, then resumes after a complete event boundary, forwarding raw upstream bytes unchanged. Preserve upstream response events and session-owned cleanup.

DeepSeek request handling preserves the requested thinking/effort fields and reports effective local behavior without claiming unsupported budget control. Its text-only image fallback is deliberately model-scoped; other models retain their multimodal input. Changes here need focused offline coverage for model selection/caps, thinking pass-through, image scope, heartbeat interval, relay fidelity and cleanup.

Ollama profiles bind declared client windows to exact IDs in
`MODEL_CONTEXT_OVERRIDES` and pin tiers through `MODEL_SELF_ROUTE_MODELS`.
`inkling-2-mini-unbound-v3` and its normalized `:latest` tag declare
1,048,576 tokens. The Ollama model definition owns its `num_ctx`, batch size,
and DFlash2 settings. The relay forwards requests to Ollama without injecting
inference options. The original `inkling-2-mini` has a separate tuned `mlx-vlm` preset; a real
installed Ollama model with that ID can also use the native Ollama route.
Unknown installed Ollama IDs inherit their saved native defaults without a
blanket medium/max effort, while exact known presets retain their overrides.

Qwen3.8 reference-price naming is opt-in through
`OLLAMA_QWEN38_PRICING_ALIASES=1` in the local `config.sh`; the default keeps
legacy IDs unchanged. With the flag enabled, `MODEL_ID_ALIASES` resolves
`qwen3.8-abliterated:27b-dflash` to `abliterated-dflash/qwen3.8-27b` and
`qwen3.8:27b-dflash` to `dflash/qwen3.8-27b`. The two explicit new
namespace aliases normalize `:latest` to the untagged form even without the
opt-in, so choosing a native catalog entry preserves the same plan. Other
tags remain distinct. These are native Ollama copies
of the respective manifests, retaining their parameters and model identity.
Both aliases declare a 262,144-token window, self-route every tier and use
11435, never the bare `qwen3.8-27b` MLX route. The abliterated copy keeps
medium effort; the standard copy joins the relay's exact DFlash allowlist
and retains xhigh. The DFlash capability marker is
`qwen38-dflash-named-effort-v2`, so a running relay that cannot handle the
new standard alias is rejected for reuse without stopping its current work.
Vibe's current provider-prefix matcher associates the untagged alias names
with the standard `qwen3.8-27b` reference price. No Vibe CLI patch, raw
transcript rewrite or historical upload migration is involved. Native copy
creation and CLI `--plan` / `--apply-only` do not load models.

The optional Ollama-to-Songe integration was retired in 0.7.28. Ollama Qwen
DFlash selections use the direct relay, including their existing reference-price
aliases. There was no standalone `songe` provider. The retired Songe-only
`qwen3.6-hauhau:35b-a3b-mlx` selection and its `:latest` form are blocked by
shared model validation. Direct launch reports `crouter splash --model qwen3.6`
as the replacement; catalogs filter the IDs, and the unified gateway rejects
them as unknown models. The Hauhau GGUF ID
`qwen3.6-hauhau:35b-a3b-q4_k_p` still selects the Ollama relay. This change
removes no Songe application, model files, data or running service.

## Configured local model client budgets

The Ollama model planner clears CLIENT_OUTPUT_TOKENS for each selection and
sets128000 only for the configured standard/abliterated Qwen3.8 DFlash IDs and
the Qwen3.6 Hauhau GGUF ID. Bonsai2.5 declares the same fallback.
Aliases normalize first; unknown models and other Ollama routes keep their
existing output policy. Model-output capability remains unknown; an explicit
model/user output limit still wins. Native sampling/context/batch/drafting is
not overridden. See [the exact scope](local-client-output.md).

## Inkling Claude Code output budget

Both Inkling providers declare a separate `CLIENT_OUTPUT_TOKENS=128000` fallback.
For their real, unknown model IDs this selects Claude Code's documented software
ceiling instead of its32000 default, without claiming a model-output capability.
`MAX_OUTPUT_TOKENS` from an explicit model/user limit takes precedence. Launch
plans retain unknown top-level `maxOutputTokens:null` and report the configured
client budget/source under `client.outputBudgetTokens` / `outputBudgetSource`.
Provider loading resets the fallback to prevent leakage. This only affects the
Claude child environment, not native inference arguments or global settings.
See [the complete contract](inkling-claude-output.md).

## Shared local process and peer inspection

`lib/process-inspection.js` supplies bounded read-only process captures,
monotonic inspection windows and the pre-dial admission pool. The existing
portable `ps` PID/birth/parent evidence is unchanged. Cancellation, timeout
or output overflow signals only the owned inspection subprocess and waits
for actual child close/reap, not merely an early exec callback. A normal
nonzero inspector exit can retain bounded partial evidence so an incomplete
listener listing is not confused with a checked empty port. The shared
process helper is not permission to force-kill a native model.

Convert a caller's wall-clock deadline once and propagate its monotonic
expiry through nested native/adapter probes, process checks, projector
metadata and readiness. Late asynchronous proof, delayed timer callbacks,
and JSON decoding crossing the deadline cannot authorize a socket or
readiness receipt. Preserve the existing 500ms lsof inspection window,
2s built-in Splash status/peer proof, registered 1.5s/4 MiB status/proof
limits, legacy 3s native/1s adapter health and the original startup and
15-second cooperative session-stop budgets. A raw socket is destroyed on
failed/cancelled proof; once handed off, clear only the inspection timer.
The request scope still owns an arbitrarily long successful native stream.

The registered adapter now uses the same pre-dial admission mechanics as
legacy adapters and the implicit local gateway: four physical proofs and
64 live admissions, with its existing 1.5s total proof budget covering queue,
lease reads and actual native peer. Unified remains 1025ms and legacy 3s.
Queued or abandoned admission cannot open or reuse a native connection;
physical capacity remains reserved until the inspection actually completes.
These are verification bounds, not limits on already admitted native
inference streams. Native generation and exact live-lease checks remain
separate from external current-user ownership; no route or lease is added.

## Retained built-in native preset lifecycle

The fixed-port Bonsai, Inkling MLX and Inkling Unbound presets share
`legacy-runtime.sh` (launch/owned-child cleanup) and `legacy-local-runtime.js`
(model, context, listener and process-generation evidence). The current-user
listener is discovered through `lsof`; a unique wildcard listener is only a
candidate until an accepted IPv4 loopback socket is proved. Linux verifies the
reverse tuple and process socket FD through procfs, and macOS uses system lsof
even when that binary is not on PATH. Missing, foreign or ambiguous evidence
never authorizes HTTP or starts a replacement over an occupied endpoint. Only
the helper's explicit checked-absence/loading result (exit 3) permits a
startup or poll retry; generic subprocess/import failure is not absence.

Each native metadata request and adapter health request uses its own verified
accepted socket. Native model/file, exact ID, declared context, and adapter
upstream/default-inheritance checks remain in effect; a matching JSON report
alone is not ownership. The old native 180/300 startup polls and three-second
per-metadata, one-second adapter health, ten adapter polls, and 60-second
heartbeat settings are retained. Listener discovery is independently bounded;
metadata JSON and the no-load launcher declaration are capped at 4 MiB, and
the declaration uses the shared 15-second inspection/cleanup bound. An owned launcher must actually become the
listener; the existing exec-chain contract preserves its PID. A different
listener born during startup is not adopted. Cleanup uses captured child birth
and parent evidence and never signals a merely borrowed service.

Each newly launched preset adapter receives a sealed native generation binding
and proves the actual native connection before sending each inference body;
four concurrent proofs, 64 outstanding admissions and a three-second aggregate
proof budget prevent queued requests from opening unbounded native sockets.
Interactive sessions carry the worker's exact ready pair into the wait gate,
which proves the actual adapter connection before forwarding and invalidates
its own requests when the pair's process identity is lost. This does not
create a persistent model lease or guarantee that native weights cannot be
changed within an already running native process.

Bonsai retains its occupied-adapter rejection. Inkling MLX and Unbound retain
reuse of an existing compatible same-user adapter after verified native and
adapter metadata. The launch records borrowing explicitly (visible in the startup log for
interactive sessions): a pre-existing
adapter is not managed by this session, even if it reports a binding marker.
Interactive borrowing also proves a native connection at admission, but cannot
prove a separate later upstream connection made inside an older standalone
adapter. Synchronous launches retain their existing checked direct adapter URL,
not the interactive gate's ongoing process checks. An older external adapter
is never upgraded or stopped by a borrower; its owner controls its lifetime.
For independent shared-session leases, use the registered local-model runtime.
No preset change alters backend sampling, cache, context allocation or unified
mode's no-cold-start behavior.

## Inkling native transport

`providers/mlx-vlm.sh` declares the independent `mlx-vlm` provider, default
`inkling-2-mini:latest`, with `inkling-2-mini` also accepted. Without a registry
override, its built-in preset uses `lib/inkling-runtime.sh`, adapter 11440 and
native 8082; no Ollama discovery, readiness or inference endpoint is involved.
Additional MLX-VLM entries come from the generic local registry. Real installed
Ollama Inkling models remain independently selectable through Ollama;
`OLLAMA_INKLING_MLX_VLM` is no longer used. Retired pseudo-MLX aliases remain
blocked with a native-provider replacement command.

The native directory is `INKLING_MLX_RUNTIME_DIR` or
`$HOME/.local/share/local-llm/inkling-mlx-vlm`. crouter invokes its existing
`start-server.sh` without inference arguments. Native sampling/APC/DSpark
settings stay in the backend, and `MLX_INHERIT_DEFAULTS=1` prevents adapter
sampler defaults from masking them while preserving explicit request fields.

Before reuse or adapter startup, native `/health` must be healthy and not
explicitly unready, and both `loaded_model` and a `/v1/models` ID must resolve
to native `model` by realpath. Adapter health must match the exact selected
ID, upstream, native model and inheritance mode. Conflicting or unverifiable
listeners are rejected without replacement. Only PIDs created by this
session are stopped; the native launcher's exec chain preserves that PID.
Planning and save-only use pure model selection and never start a service.
Both IDs keep the 1,048,576 client window and all tiers on the same ID.

The local launcher reuses Bonsai-demo’s existing `.venv-vlm`, upgraded in
place to official mlx-vlm 0.8.1; it has no separate Inkling venv. It uses
original weights and bundled DSpark, and retains BF16 KV because the
Inkling-specific Q8 path is incompatible. Offline fixtures verify transport
and lifecycle, not actual model inference or cache hit performance. This
startup path applies only to direct `crouter mlx-vlm` launches; interactive
launches use the background worker and wait gate described above. `crouter all`
does not implement per-model native startup.

## Inkling Unbound llama.cpp transport

`providers/llama-cpp.sh` is independent of Ollama and the original `mlx-vlm`
provider. Its built-in preset is `inkling-2-mini-unbound-v3`, with
`:latest` normalized to the same ID and all tiers self-routed. The configured
window is 524,288 by default. `INKLING_UNBOUND_CONTEXT_TOKENS` also accepts
1048576 when the native launcher declares 1M. Unknown selections fail before state is saved or services
are started. `lib/llama-cpp-runtime.sh` consumes the sealed plan and uses
adapter 11441 → native 8085. The native directory is
`INKLING_UNBOUND_RUNTIME_DIR` or
`$HOME/.local/share/local-llm/inkling-unbound-llama`.

Only `PRE_START` executes native `start-server.sh --check`, whose JSON declares
`model_path`, `alias` and `context_tokens`. The declaration must match the exact
alias and the configured context. The declared model path must be absolute, native health
must be `ok`, `/props.model_path` must match the declared file by realpath,
the actual per-slot `n_ctx` must meet the declared window, and `/v1/models`
must contain the alias. This verifies allocation and model identity. Compatible
native listeners are reused.
A native launch receives no crouter inference arguments, and the
adapter uses `MLX_INHERIT_DEFAULTS=1`. Its health must match selected ID,
upstream, upstream ID and inheritance mode. Conflicting listeners are rejected
without replacement; cleanup stops only session-created PIDs. Planning,
save-only and catalog operations remain offline. Interactive launch moves
these same checks into the owned worker; synchronous print/override launches
retain the original order. Unified mode does not add per-model startup.

The shared Anthropic/OpenAI adapter uses one sampler policy for declared
deployment settings and explicit client parameters. Active numeric legacy
overrides must be complete finite decimal values; probabilities are in [0,1], top-k
is a nonnegative safe integer, and output limits are positive integers.
Legacy deployment/CLI precedence and the 0.7 temperature/65,536 output
fallbacks remain unchanged. Native-default mode ignores inactive legacy
overrides and forwards only valid explicit client sampling values; zero is
distinct from omission. Model-specific signed penalties are left to native
range policies after the finite-number check.

The adapter translates explicit `output_config.effort` only for the exact
native Bonsai 2.5 and Inkling IDs. Active deployment effort for these exact
models uses the same named-level translation, without mapping custom
vocabularies for an unrelated selected model.
Bonsai 2.5 accepts `low`, `medium`, `xhigh` (Claude high/max map to `xhigh`);
Inkling preserves named levels, including `max` which its template maps to
0.99. Both top-level `reasoning_effort` and template kwargs carry the same
translated value. Missing effort preserves native defaults, explicit fields
override legacy adapter defaults, invalid levels return 400 before an upstream
request, and unrelated model IDs retain prior behavior. Budget and hard-disable
semantics are not added by this translation.

## Bonsai transport

`crouter bonsai` dispatches to the independent `bonsai` provider. Its
`ternary-bonsai-2.5-27b` model (alias `bonsai`) pins all model tiers and
declares a 262,144-token client context. The session-owned Anthropic adapter
listens on port 11439 and forwards to the native service on port 8081.
`MLX_INHERIT_DEFAULTS=1` leaves output, sampler, cache, KV and MTP settings
to the native backend.

Only `PRE_START` performs native checks and startup. Under `$BONSAI_DEMO_DIR` (default sibling `Bonsai-demo`), an installed executable `scripts/start_bonsai25_agent_server.sh` is preferred when no compatible service exists. It is started without inference arguments; its no-model-load `--check` JSON declares the expected GGUF `model_path`. A GGUF listener must report `/health.status == "ok"`, `/props.model_path` with the same realpath, and `/v1/models` containing the exact `ternary-bonsai-2.5-27b` alias. The adapter forwards that friendly upstream ID.

MLX reuse requires `/health.status == "healthy"` and matching realpaths for
`/health.loaded_model`, a `/v1/models` ID and the
`models/Ternary-Bonsai-2.5-27B-mlx-2bit` pack. The MLX identity check is
self-contained. If the GGUF wrapper is unavailable and the port is free,
startup uses `scripts/start_mlx_server.sh` with family `bonsai25`, size
`27B` and port `8081`. Compatible listeners are reused without ownership,
incompatible occupied ports are rejected, and `bonsai_stop` stops only
session-started PIDs. Planning and save-only operations stay offline.
`crouter bonsai` handles per-model startup on the direct provider path,
using the owned worker and wait gate for interactive entry while preserving
these readiness and cleanup checks.


## Splash native transport

`providers/splash.sh` selects the official Inkling 2 Mini checkpoint
(`inkling-2-mini`), HauhauCS Qwen3.6 vision MLX
(`hauhau/qwen3.6-35b-a3b`), EigenLabs Qwen3.8 27B original-weight 4bit MLX
(`splash/qwen3.8-27b`), Huihui Qwen3.8 27B Abliterated 4bit MLX
(`splash-huihui/qwen3.8-27b`) or Inkling 2 Mini Unbound v3 Q4_K_M GGUF
(`inkling-2-mini-unbound-v3`). `MODEL_SETUP` resolves the model-specific source
paths, loopback port and service name without I/O. The respective default
ports are 11570, 11571, 11572, 11573 and 11574. All logical Claude tiers, subagents
and the small/fast model route to the selected ID, and no provider-specific effort
or output budget is declared. The native client environment sets
`CLAUDE_CODE_AUTO_MODE_SERVER=0`; it does not modify user permission mode or
global Claude settings.

The old IDs `local/inkling2-mini-nvfp4` and `local/qwen36-vision` normalize to
`inkling-2-mini` and `hauhau/qwen3.6-35b-a3b` before startup. Existing servers
keep their original identity while their sessions remain active. A migration
conflict is reported rather than renaming or stopping the active backend;
after those sessions and the backend exit normally, the next launch records
the readable ID. Source paths, ports and inference settings do not change.
Historical Vibe Usage records are not rewritten. The current pricing table
has no supported Inkling/Qwen3.6 reference price, so their estimates stay zero;
Qwen3.8 IDs and price matching remain unchanged.

`inkling-unbound` and `inkling-unbound-v3` select the readable
`inkling-2-mini-unbound-v3` ID; `local/inkling-unbound-gguf` remains an alias.
That kind alone accepts a GGUF file target and requires a vision projector
GGUF file, with a directory for its matching official Inkling DFlash2 draft.
Its sources are bound by `SPLASH_INKLING_UNBOUND_MODEL_FILE`,
`SPLASH_INKLING_UNBOUND_MMPROJ_FILE` and `SPLASH_INKLING_UNBOUND_DRAFT_DIR`.
The runtime validates those files and their owned process/source identity.
Existing directory-based kinds and independent Ollama/llama.cpp Unbound routes
retain their contracts. Unsupported Unbound reference pricing remains zero;
its readable ID does not itself prove live usage ingestion.

`lib/splash-runtime.sh` invokes `lib/splash-runtime.js` during `PRE_START`.
The Node helper remains the process and lease registry. Interactive direct
launch starts its acquisition in the background and gives Claude Code a
per-session HTTP loopback wait gate on an ephemeral frontend port, leaving
the native backend port unchanged. The gate holds requests until the registry has fully
verified native readiness, then forwards native Messages request bodies and
response streams unchanged. It performs no message translation or request
replay. The helper
starts `splash serve` with the engine model ID, local target, draft directory,
required Unbound projector file and listener port. `--mmproj` is added only
for the Unbound GGUF kind. The two bare public Inkling IDs use internal
`splash/<public-ID>` engine names to meet Splash's owner/repository requirement,
plus official `--served-model-name <public-ID>` and `--announce-served-name`
API identity flags. `/status.instance.model` exposes the engine ID;
`/v1/models` advertises the public ID first and the engine ID, while responses
and usage records report the public ID. Slash-qualified Qwen IDs remain
unchanged. The alias flags do not override sampling, thinking, memory/context
planning, cache, concurrency or native precision/drafting policies; those
remain Splash's responsibility.

The per-session gate's parent/child registration, cooperative cancellation
and native request-scoped transport cleanup are shared with the local worker
gate. Splash still releases only its own verified acquisition/lease, and the
250 ms warm grace and production lifecycle/transport deadlines are unchanged.

The registry serializes acquisition, tracks the server PID and process start
identity, and verifies the native `/status` instance/engine model/real target
path and `/v1/models` public and engine IDs before leasing a managed server.
`splash-endpoint.js` attaches HTTP only to an already connected loopback
socket proven to belong to the recorded native process (Linux reverse
TCP tuple/socket FD, macOS system lsof). `splash-lease.js` binds acquisition
receipts to the immutable runtime configuration, native process birth,
instance and exact session token in the sealed ready record. Sibling lease
updates do not invalidate a surviving receipt. The interactive gate checks
that receipt before and after connected-peer preparation, never pools or
redials an approved socket, and periodically revokes its own active/pending
transport when the lease or native birth is lost. The synchronous direct
handoff verifies the same receipt and actual endpoint before returning the
native URL, but subsequent connections owned by an external direct client
are outside the gate's continuous verification.
`splash-registry.js` retains the six legacy state kinds while sharing the
registered-model process-birth checks, atomic record writes and whole-lock
retirement. A stale remover cannot delete a newly published lock generation;
new recoverable owners have generation-bound recovery markers. Model and
sorted per-port locks protect concurrent startup/release within the configured
Splash state directory, and a native exit does not transfer live leases or
their listener reservation to a replacement runtime.

An unmanaged occupied port, another source configuration or changed server
identity is rejected; matching a port or an API-reported PID alone is not
ownership. Sessions for the same configuration share leases. `POST_STOP`
releases that session's preallocated exact claim and stops only its own wait
gate. A verified original parent can recover an exited gate's claim even if the
helper never returned complete JSON. Last-lease shutdown records authorization
and drain progress before signalling the verified native process; its
original graceful drain and startup budgets are unchanged. Other sessions'
gates and already running Claude clients are unchanged. Runtime records and
logs are private to the state directory. Interrupted or unverifiable lock
recovery reports the marker path and fails closed; a child spawn not yet
durably registered is specifically non-recoverable. Inspect the state
directory and process ownership before manual recovery. The helper does not
delete ambiguous recovery markers or kill another service.

A 250 ms startup grace period obtains the actual `maximum_context_tokens`
when acquisition is already ready. That native value bounds the direct
Claude client's runtime window, up to the declared planning ceilings of
1,010,000 for official Inkling and Unbound, and 262,144 for Qwen3.6 and both
Qwen3.8 variants. A cold client starts provisionally with the declared ceiling
while the gate waits. If the eventual verified native capacity is smaller,
the gate returns an explicit HTTP 503 with a selected-model command using
`SPLASH_WAIT_FOR_READY=1` instead of forwarding an incompatible request.
That override makes the next interactive launch wait synchronously for actual
context; an ordinary cold re-entry could otherwise repeat the mismatch after
last-lease shutdown. It introduces no context cache or backend keepalive. It never truncates input or
changes the client context of an existing session. This grace period is a
startup rule, not a measured model-loading speedup.
`-p` / `--print` bypasses the early gate: the existing synchronous acquisition
finishes before client launch, supplies the actual bounded context, and keeps
the native backend URL. Those declarations do not add `--max-context` or
`--max-memory` to Splash. Help, version, catalog reads, `--plan` and
`--apply-only` execute no native startup or model loading.

Unified routes use the exact model endpoint map so Qwen3.6 and Qwen3.8
variants are not sent to the default Inkling listener. `crouter all` does not
acquire Splash leases, start its backends, or apply a live per-model context to Claude Code. It can
route to the selected model's native endpoint while that managed backend is
already running. Existing gateway sessions retain their route snapshots.
See [the Splash provider guide](splash-provider.md) for configuration and
usage. This contract does not assert a live-client or tool-call test result.

## Passive catalog observers

`CROUTER_METADATA_PASSIVE=1` makes status metadata report command-based
authentication as unknown without evaluating the credential command. It does
not grant access or change normal launches. HAPI public catalog observers use
this flag and `CR_ACCOUNT_LIVE_NETWORK=0`; missing authentication evidence must
preserve prior public metadata instead of deleting configured model rows.

Songe `root` metadata identifies the native learner separately from its public
routing `id`. Resolve this binding only during `PRE_START`, retaining no-I/O
`MODEL_SETUP` and planning. `songe-metadata.js` reads bounded loopback service
and catalog metadata, rejects ambiguous public IDs and conflicting roots,
and verifies the installation identity across the snapshot. Shared
`local-endpoint.js` listener discovery supplies a unique current-user
candidate (stock macOS lsof, including PATH fallback); each actual metadata
socket must independently prove its accepted connection and process birth
before HTTP. Wildcard and dual-stack listeners retain valid IPv4 loopback
compatibility. Missing/ambiguous ownership does not authorize an endpoint.
The existing 2 MiB per JSON read, 5s read and 10s/15s aggregate startup
budgets include inspection, metadata decoding and the binding helper; a
monotonic deadline cannot be extended by a wall-clock change or delayed
timer. Catalog exports
use the native identity and mark ambiguous rows incomplete; the private
protocol adapter uses exactly the resolved public alias. Invalid origins
cannot become remote discovery endpoints.

An explicit serve-only Splash binding verifies the resolved public learner's
configuration and active version before acquiring its native lease, then
rechecks the same process generation, installation/alias/version after the load. Missing or
redirected active-version evidence is not permission to serve a learned
adapter. Shared Splash port planning preserves configured sources and distinct
listener ports. Native and catalog context limits are intersected with any
smaller sealed client ceiling without mutating the sealed launch plan.
Unknown metadata does not establish a context limit or trainability.

`songe-adapter.mjs` owns its listener from socket allocation through cleanup.
It binds loopback port zero directly, publishes readiness only for its exact
parent-registered child and model/alias/upstream binding, and verifies the
actual health connection against that child within the original 1s status
bound. The launcher invokes the ready helper as its real registered parent's
direct child, not through command substitution, and consumes its no-newline
URL from a private temporary file that is removed after the check. The private owner/frontend records carry the complete checked
Songe receipt; the health marker reports only the captured process evidence.
The adapter retains native defaults and never inherits an earlier MLX
provider's allow-any-model policy. Before each inference (including a
synthetic tool-loop reply's authorization), `songe-endpoint.js` uses the
shared four-physical/64-live pre-dial admission and three-second proof budget
to bind its actual connected Songe socket. A rejection attaches no writer;
an admitted stream remains caller-owned, independent of later proof timers.
Parent death closes the private adapter and its active transports. For
interactive startup the shared wait gate receives the worker-owned adapter's
birth record with its endpoint and uses its own actual accepted socket as
well as the exact parent/worker/adapter identity recheck. Even a still-live
child cannot donate its detached port to another listener; a transient
failure can recover only on the originally witnessed process. Direct
synchronous startup retains its checked private URL. crouter never starts,
signals, reconfigures or owns the learning service, and cannot prove Songe's
internal native hop or later in-process learner configuration from the
separate serve-only startup checks.
