# Changelog

All notable changes to this local setup are documented in this file.

## [Unreleased]

### Added

- Extract zero-dependency `lib/http-proxy-utils.js` (safe JSON parsing, header helpers, bounded request body reading, long-lived server setup) and add `test/http-proxy-utils.test.js`.

### Changed

- Seal direct Songe metadata, learner alias, private adapter readiness, interactive wait gate and actual inference sockets to their independently verified process generations. Reuse bounded current-user listener discovery and pre-dial admission; preserve native defaults, legitimate external service ownership, synchronous/interactive behavior, serve-only Splash startup checks and prior timing bounds. Fail closed on replacement listeners, late/cancelled evidence and unverified adapter health without replaying input or stopping external Songe.
- Unify read-only local process inspection, actual peer proof and bounded adapter admission. Cancel only owned inspection children and await physical close, reject late metadata and ownership using shared monotonic budgets, and limit registered native proof to four physical/64 live admissions without limiting active inference streams. Preserve provider-specific deadlines, PID birth format, and cooperative native/session cleanup. Restore the retained Bonsai planned native port and migrate old offline fixture boundaries without weakening identity/port assertions.
- Unify the retained built-in Bonsai and Inkling native launcher/adapter lifecycle. Verify actual accepted metadata and managed inference sockets against the selected process generation, reject competing startup listeners without adopting or stopping them, and bind interactive gates to the ready adapter. Compatible older external Inkling adapters remain explicitly unmanaged and untouched; preserve direct URLs and native inference defaults.
- Resolve unified model overrides, native socket targets and implicit local ownership policy together. Preserve literal model IDs and IPv6 loopback routing, bound fresh same-user inspections before raw dial, and reap cancelled/late inspector children without leaking permits or sending input to a different endpoint.
- Bind registered local native/adapter health and inference to the actual connected process pair, and carry exact durable lease receipts through interactive gates and synchronous handoff. Revoked gates stop only their own active streams; prior-version adapters retain safe release without minting unchecked new leases.
- Bind built-in Splash readiness and native transport to the committed exact session lease and immutable native generation. Verify kernel ownership of each connected metadata/data socket before sending HTTP, recheck registry state around gate admission, invalidate revoked/native-dead sessions without touching sibling leases, and retain the synchronous checked direct-URL handoff, existing timing/context limits and native body/stream semantics.
- Rework the shared local/Splash waiting transport around a single cancellable native admission. Poll client disconnects between queued admissions, keep exact owner/worker/adapter identity checks off the HTTP event loop, reconcile request/socket terminal flags, and close an unfinished upload after an early native response. Preserve the 64 live slots, startup/owner/stop/transport budgets, native response semantics and no-replay behavior.
- Unify installer/uninstaller ownership, portable executable resolution and checked configuration loading. Publish shortcut/config/ownership data under a private transaction lock, compensate verified writes after failure or signal, repair only an unchanged recorded moved shortcut, and reject linked/changed configuration and recursive native executables before startup. Native Claude retains the caller's environment.
- Unify the interactive home, model/source picker and checkout-only OpenRouter compatibility path. Treat bracketed paste as text, bound and restore terminal input/child operations, validate inventory snapshots, and reject stale explicit saves or invisible changes to the displayed Continue target. Reuse the scoped public catalog; legacy cache hints never provide launch authority.
- Harden the native oMLX provider, directory and telemetry lifecycle: exact loopback metadata binding and elapsed startup deadlines, checked owned-child/port reservations, final producer-log drain, request/UID-aware log attribution, rotation-safe JSONL dedup and time-weighted observed power windows. Preserve the native hardware interfaces; ambiguous or missing measurements stay unknown.
- Unify local adapter protocol validation across MLX/OpenAI request history, JSON and SSE completions, tool identity/selection policy and loop detection. Reject unsupported token counting without dispatch, preserve exact native Ollama operation boundaries, validated usage and model identity, media budgets, and the existing stream/runtime limits.
- Unify local model registration, bounded registry publication, catalog/home/unified metadata and direct selection on a checked profile revision. Explicit registered IDs retain their own endpoints, caps and tier identity without borrowing legacy preset settings.
- Make encrypted device migration a checked file/credential transaction: bounded and verified rollback backup, preimage and final readback checks, ownership-aware compensation, coherent export/verify snapshots, and lossless environment overlay. Preserve the existing archive format and encryption.
- Re-export `http-proxy-utils` primitives through `lib/proxy-common.js` and guard `model_map` key lookups in `bin/gateway` and `lib/gateway-helpers.js`.
- Expand `scripts/check-node-syntax.sh` to cover `test/*.js` and `test/*.test.js` with safe existence guards.
- Harden `.github/workflows/ci.yml` with least-privilege `permissions: contents: read`, `concurrency`, `timeout-minutes`, `actions/setup-node`, guarded `node --test` / `py_compile` loops, and `python3 -m py_compile lib/*.py test/*.py`.
- Fix `bin/crouter` root-relative symlink resolution, `lib/auth.sh` portable `mktemp` usage, and `test/selection.sh` PTY stdin isolation.
- Align `gemini-web` test fixtures (`test/antigravity-model-refresh.sh`, `test/fixtures/provider-config-2026-11-07.json`) with `gemini-4-helium` tier/alias contract.
- Harden gateway token timing-safe checks, hook guards, loopback account-live models API URL inference, and `CR_MODELS_ACCOUNT_LIVE` propagation across route-build candidates (`ef2cfca`, `790d0a3`, `9a86a59`, `a541462`, `55fe7a6`, `5d8a43e`).
- Harden `cadda86` and surrounding audit commits: shallow-copy `candidatePayload` in `bin/gateway`, enforce `0600` permissions and deferred `PROVIDER_MCP_CONFIG` export in `lib/assets.sh`, use `Map`-based conflict/label handling in `lib/device-migration.js`, add `env -0` Vertex region discovery and `crouter_safe_eval` guard on `POST_STOP` in `lib/launch.sh`, and align CI/pre-push hook fixtures (`1be420c`, `605e3b7`).
- Rework audit follow-ups: normalize candidate auth defaults in `lib/route-build.js`, guard fd 3 before `exec 3<&0` in `lib/launch.sh`, register `PROVIDER_MCP_CONFIG` before rendering in `lib/assets.sh`, and ignore `.ruff_cache/` / Python cache artifacts in `.gitignore`.
- Add `crouter_stop_pid_wait` helper and `CROUTER_ALLOW_UNSAFE_HOOKS` warning in `bin/crouter`, align `.githooks/pre-push` / `AGENTS.md` / `README.md` with `node --test` and `py_compile`.
- Harden launch environment handling, local session exports, and device-migration rollback guards across `lib/launch.sh`, `lib/local-runtime.sh`, `lib/local-session.sh`, `lib/device-migration.js`, `lib/migration-archive.js`, `lib/provider.sh`, and `lib/unified.sh` (`41c2f5c`, `b5e9e37`, `624ca20`, `1df31ea`).
- Harden `bin/crouter` PID validation (`KEYPOOL_PID`), `lib/launch.sh` Vertex region validation, and `docs/README.md` indexing (`cb9740c`, `4310244`, `9056ba1`).

## [0.8.7] - 2026-12-06

### Changed

- Allow `splash/qwen4-35b-a3b` (`qwen4`) in the `splash` provider to bind either a local MLX checkpoint directory or a local GGUF checkpoint (`SPLASH_QWEN4_MODEL_FILE` / `SPLASH_QWEN4_MODEL_DIR`) with an optional vision projector (`SPLASH_QWEN4_MMPROJ_FILE`, `--mmproj`), enforcing GGUF projector identity verification before lease reuse or release.

## [0.8.6] - 2026-12-05

### Added

- Add `splash/qwen4-35b-a3b` (`qwen4`, `qwen4-35b-a3b`) to the `splash` provider with 1M (`1048576`) context, `DFlash2` drafting support, and port `11577` (`SPLASH_QWEN4_PORT`), raising the Splash runtime/session context cap validation to `1048576`.

### Fixed

- Remove `MODEL_SELF_ROUTE_MODELS="*"` from `providers/gemini-web.sh` and `providers/antigravity.sh` so default launches preserve distinct `opus=gemini-4-carbon`, `sonnet=gemini-4-neon`, and `haiku=gemini-4-hydrogen` tier mappings instead of collapsing all tiers to `gemini-4-hydrogen`.

## [0.8.5] - 2026-12-04

### Added

- Add `qwen4-uncensored:35b-a3b-mlx` and `qwen4:35b-a3b-mlx` Ollama profiles with 1M (`1048576`) context, `qwen4` renderer KV system-order prompt-cache preservation, and `xhigh` effort defaults.
- Add `gemini-web` provider (`providers/gemini-web.sh` and `lib/gemini-web-common.sh`) for local Gemini Web API gateway routing.

### Changed

- Collapse redundant Antigravity Gemini/Claude effort-suffix variants into bare family model IDs (`lib/account-live-catalog.js`, `providers/antigravity.sh`, `providers/antigravity-claude.sh`) and simplify `ollama`, `bonsai`, and `splash` declarations by removing retired legacy aliases and redundant local model blocks.

## [0.8.4] - 2026-11-30

### Added

- Add `CROUTER_DISABLED_PROVIDERS`, a space-separated list matched against exact
  provider names, to hide disabled providers from lists and catalogs and reject
  new provider sessions while preserving existing sessions, model files and
  tuned parameters.
- Skip disabled providers' network discovery in `models --local-json` and
  report their catalogs as authoritatively empty so consumers can remove stale
  model entries.

## [0.8.3] - 2026-11-29

### Fixed

- Resolve every Songe learner from catalog `root` metadata instead of mapping
  only the default model. Preserve native model names in Claude usage and HAPI
  catalog rows while keeping Songe's public routing aliases internal.
- Apply each Songe model's published context ceiling at runtime without
  increasing a smaller planned ceiling; retain native sampling defaults.
- Add passive metadata status checks that skip credential-producing commands
  for catalog observers while keeping ordinary authentication unchanged.
- Reject ambiguous or conflicting Songe model bindings before inference and
  preserve compatibility with explicitly configured legacy default aliases.

## [0.8.2] - 2026-11-29

### Added

- Add a standalone local `songe` provider with a session-owned Anthropic-to-OpenAI
  adapter. Keep the native selected model and outward usage identity while
  routing through Songe's learning alias, without forcing sampling or output
  settings over backend defaults.
- Verify an explicitly configured Songe-to-Splash serve-only binding before
  acquiring the managed model lease. Include Songe's public local model
  identities in `models --local-json` for integration consumers such as HAPI.
- Document Quick Dream's user-feedback learning and new-session lesson
  application. The current Splash binding does not enable Deep Dream adapter
  training/deployment; this does not declare the model architecture unsupported.

## [0.8.1] - 2026-11-29

### Added

- Add `crouter models --local-json`, a credential-free schema-1 catalog for
  Splash, llama.cpp, MLX-VLM, Bonsai and Ollama. Export canonical public IDs,
  exact model settings and verified modalities without starting backends,
  loading weights or changing model defaults. Registered profiles remain
  visible when their model disks are disconnected.
- Bound loopback Ollama tag/capability discovery to a four-second metadata
  budget. Mark unavailable or incomplete tag inventories with
  `incompleteProviders: ["ollama"]` so consumers can retain previous entries;
  omit unknown capabilities and keep native inference defaults unchanged.

## [0.8.0] - 2026-11-29

### Added

- Add a schema-1 local model registry and `models <provider> --add-local`
  registration for `mlx-vlm`, `llama-cpp`, `splash` and Bonsai profiles backed
  by MLX-VLM or llama.cpp. Registration validates local configuration without
  downloads, backend startup or default-selection changes. Expose registered
  IDs in model lists, pickers and unified endpoint metadata.
- Bind per-model source, Python/binary, optional draft/projector, ports,
  explicit limits/effort and extra argument arrays. Preserve unknown limits
  as unknown and inherit backend inference defaults. Keep existing tuned
  presets unless the registry explicitly overrides their exact provider/ID.
- Retain interactive early entry and synchronous print/override paths for
  registry models. Unified mode still does not cold-start local backends.

### Changed

- Allow real installed Ollama Inkling IDs independently of MLX-VLM. Remove
  blanket effort defaults for unknown Ollama IDs while preserving exact known
  model tuning and rejection of retired pseudo-MLX aliases.

## [0.7.32] - 2026-11-29

### Changed

- Open interactive `mlx-vlm`, `llama-cpp` and `bonsai` Claude Code sessions
  while a session-owned background worker performs the original provider
  startup. Reuse the session loopback wait transport to hold requests until
  native service and adapter verification succeeds, without message rewriting
  or request replay. Preserve the sealed plan, native identity, service ports
  and backend inference defaults.
- Retain synchronous startup for `-p` / `--print` and add
  `CROUTER_LOCAL_WAIT_FOR_READY=1` for synchronous interactive launches of
  those three providers. Help, version, plan and apply-only remain free of
  backend startup. Ollama service/relay checks and lazy model loading, and
  Splash's existing gate and context behavior, are unchanged.
- Scope exit cleanup to the session's gate and background worker; the worker
  runs its original provider stop hook and preserves reusable services that
  it did not start. Already running sessions are unchanged.

## [0.7.31] - 2026-11-29

### Changed

- Open a new interactive direct Splash Claude Code session while backend acquisition
  continues in the background. A per-session loopback wait gate forwards
  requests only after the existing process, source, model and native API
  readiness checks pass; native request bodies and response streams retain
  their format, with no request replay.
- Allow a 250 ms grace period for a ready backend to provide its actual
  context. Cold launches provisionally declare the existing model ceiling;
  a smaller eventual native capacity returns an explicit 503 with a
  `SPLASH_WAIT_FOR_READY=1` recovery command to synchronously obtain actual
  context instead of silently truncating requests. Keep official Splash
  inference defaults and the existing acquire/release ownership contract.
- Stop only the exiting session's gate and release its lease. The existing
  last-lease cleanup still controls native backend shutdown; already running
  Claude sessions are unchanged.
- Preserve synchronous readiness, actual context and the direct native URL
  for `-p` / `--print` scripts. Help, version, plan and apply-only operations
  retain their no-backend-start behavior.

## [0.7.30] - 2026-11-29

### Added

- Add Inkling 2 Mini Unbound v3 Q4_K_M GGUF to the native Splash provider,
  selected with `inkling-unbound` or `inkling-unbound-v3`. Use the readable
  `inkling-2-mini-unbound-v3` ID in new usage records and keep
  `local/inkling-unbound-gguf` as an alias.
- Bind the GGUF target, required vision projector and matching Inkling
  DFlash2 draft to a separate listener at port 11574. Keep Splash's automatic
  inference settings and read its live context up to the 1,010,000-token
  planning ceiling. The existing four Splash models and independent Ollama
  and llama.cpp Unbound routes remain available. A real Unbound Claude Code
  call was parsed and accepted by Vibe Usage with the readable model name;
  authenticated readback confirmed its unsupported reference cost remains zero.

### Fixed

- Fix startup of the readable bare Inkling IDs introduced in 0.7.29: Splash
  requires an owner/repository engine ID. Use internal `splash/` engine IDs
  with official `--served-model-name` and `--announce-served-name` API aliases
  so responses and usage keep the readable public names. These identity flags
  do not override sampling, memory, context or reasoning settings.

## [0.7.29] - 2026-11-29

### Changed

- Use readable native Splash usage IDs `inkling-2-mini` and
  `hauhau/qwen3.6-35b-a3b` for Inkling and Hauhau Qwen3.6. Keep their previous
  IDs as aliases and preserve commands, local sources, ports and inference
  defaults. Qwen3.8 IDs and their Vibe Usage pricing identity are unchanged.
- Apply the new usage names to newly persisted client records after the old
  backend and its sessions exit normally. Do not rename active backends or
  rewrite historical Vibe Usage records. Unsupported Inkling and Qwen3.6
  reference prices remain zero rather than using a fabricated price.

### Fixed

- Fail closed when a recorded Splash process identity cannot be verified but
  its PID is still alive. Preserve the server record and session leases
  rather than pruning ownership or stopping an unverifiable process.

## [0.7.28] - 2026-11-29

### Removed

- Remove crouter's optional Ollama-to-Songe routing and session-owned Songe
  adapter, including the Huihui MLX learner route. The direct Ollama relay,
  its Qwen pricing aliases and client output budgets remain available.
- Retire the Songe-only `qwen3.6-hauhau:35b-a3b-mlx` selection, including its
  `:latest` form. Direct launch rejects it with the actionable replacement
  `crouter splash --model qwen3.6`; catalogs filter it and the unified gateway
  rejects requests for it.
  Keep the direct Ollama Hauhau GGUF route and native Splash, MLX-VLM and
  Inkling routes.
  This removes the crouter integration, not the Songe application, models,
  data or running services; no standalone `songe` provider existed.

## [0.7.27] - 2026-11-29

### Added

- Add separate Splash routes for the existing Qwen3.8 27B EigenLabs
  original-weight and Huihui Abliterated 4bit MLX checkpoints, selected with
  `qwen3.8` and `qwen3.8-huihui`. Keep model-specific ports, source identity,
  lease ownership and Splash's automatic inference settings.
- Preserve the `qwen3.8-27b` model basename in distinct `splash/` and
  `splash-huihui/` IDs so usage records retain both model and variant identity.
  On 2026-11-29, live Claude Code transcripts for both variants were parsed
  and accepted by Vibe Usage; authenticated readback confirmed nonzero
  reference-cost estimates for both distinct model IDs.

### Fixed

- Retry APFS `EINVAL` during stale Splash lock recovery only after the lock
  generation's device/inode has changed or disappeared. Preserve errors for
  the same generation rather than masking an unrelated filesystem failure.

## [0.7.26] - 2026-11-29

### Added

- Add an independent `splash` provider for official Inkling 2 Mini and
  HauhauCS Qwen3.6 vision MLX through Splash's native Anthropic Messages API.
- Manage model-specific ports with identity-checked runtime leases. Sessions
  share a crouter-owned backend, and the final lease releases that backend
  without stopping unrelated listeners.
- Read the running backend's `/status` context for the Claude Code client
  declaration. Leave Splash's sampling, effort, memory and server context
  defaults unchanged.
- Map exact Splash model IDs to their individual endpoints in `crouter all`
  without automatically cold-starting the backends.

### Fixed

- Send the exact UTF-8 byte length of rewritten gateway request bodies as `Content-Length` so native Splash backends do not receive unsupported chunked requests.

## [0.7.25] - 2026-11-28

### Added

- Select the Qwen3.6 Hauhau MLX learner through Songe with
  `crouter ollama --model qwen3.6-hauhau:35b-a3b-mlx`. The installed Hauhau
  GGUF keeps its own Ollama model ID and route.

## [0.7.24] - 2026-11-28

### Added

- Opt in to route Huihui Qwen3.8 requests through a dedicated Songe MLX
  learner while retaining the canonical Vibe Usage model ID and token usage.
  Other Ollama selections keep their existing routes.

## [0.7.23] - 2026-11-28

### Added

- Allow the native Inkling Unbound route to use a configured 1M context.
  Check the native launcher's declaration and the active service's allocation
  before launching Claude Code. Existing 512K configurations remain supported.

## [0.7.22] - 2026-11-28

### Added

- Route the installed `inkling-2-mini-unbound-v3` Ollama model with a
  1,048,576-token Claude Code context and a 128,000-token client output
  budget. The `:latest` tag resolves to the same model.

## [0.7.21] - 2026-11-28

### Fixed

- Complete the Claude Code128,000-token client fallback for the configured
  Qwen3.8 standard/abliterated DFlash and Qwen3.6 Hauhau profiles, before either
  direct Ollama or Songe routing, and for Bonsai2.5. Keep aliases, pricing IDs,
  saved model selection and native inference defaults intact.
- Scope the Ollama fallback to exact configured profiles and clear it on every
  model selection; unrelated Ollama models retain their existing client policy.

## [0.7.20] - 2026-11-28

### Fixed

- Give both Inkling providers a Claude Code-only128,000-token fallback request
  budget, the client's documented ceiling for unknown real model IDs, instead
  of silently inheriting its32,000 fallback. Keep model output capability
  unknown and explicit model/user output settings authoritative.
- Show the effective client output setting and source in launch plans; retain
  native backend sampling, context, KV, caching and drafting ownership.

## [0.7.19] - 2026-11-28

### Removed

- Retire the legacy Ternary Bonsai 2 27B route and its adapter-specific
  inference settings. The independent `bonsai` provider now launches Bonsai
  2.5 27B through adapter 11439 and native port 8081. The legacy model IDs are
  rejected.

## [0.7.18] - 2026-11-28

### Added

- Route the two local Qwen 3.8 DFlash variants through Songe with
  `OLLAMA_SONGE=1`. The adapter keeps the Claude-facing model ID for Vibe
  Usage and selects the corresponding original Songe learner for inference.

## [0.7.17] - 2026-11-28

### Fixed

- Start Antigravity Claude on the Opus 5.5 family at Medium and let `/effort`
  select an account-supported tier for Opus or Sonnet 5.5 on a compatible
  proxy. Explicit tier IDs still pin their level.

## [0.7.16] - 2026-11-28

### Fixed

- Pin the MiniMax Token Plan MCP to `minimax-coding-plan-mcp==0.0.5`. The
  previous `0.0.4` pin declared `mcp[cli]>=1.6.0` with no upper bound, so a
  fresh resolve pulled MCP SDK 2.x, where `FastMCP` was renamed to
  `MCPServer`; the server then aborted at import and the session MCP closed
  its connection. Release `0.0.5` declares `mcp[cli]<3,>=2.0.0` and is verified
  over stdio against `initialize` and `tools/list`.

## [0.7.15] - 2026-11-28

### Added
- Add local fast-entry lifecycle and `splash` deferred startup documentation.

## [0.7.14] - 2026-11-27

### Fixed
- Harden provider catalog normalization and gateway route token checks.

## [0.7.13] - 2026-11-26

### Fixed
- Improve model state write-back locking and account-live cache scoping.

### Fixed

- Pass Antigravity Gemini 4 family IDs through to the proxy so Claude Code can
  select an account-supported tier with `/effort`. Explicit tier IDs and the
  default Gemini model keep their existing IDs.

## [0.7.14] - 2026-11-28

### Removed

- Remove the `crouter run` subcommand. Scripts that pass arguments should call
  `crouter <provider>` or `crouter app <name>` directly. Bare `crouter` opens
  the interactive home in a terminal and launches the saved target when stdin
  or stdout is redirected.

## [0.7.13] - 2026-11-28

### Added

- Independent `llama-cpp` provider for the configured Inkling 2 Mini Unbound
  v3 GGUF runtime: native launcher on 8085 and a session-owned Anthropic adapter
  on 11441. Static discovery and all tiers use `inkling-2-mini-unbound-v3`;
  `:latest` normalizes to that ID. Unknown models are rejected.
- Native reuse checks health, the launcher's declared model-file realpath,
  exact alias, and at least the declared 512K per-slot allocation. The 1M Q8 KV
  profile failed memory allocation on the 64GB host; the 512K declaration does
  not itself claim successful allocation. Relative model declarations are
  rejected. Incompatible listeners are rejected without replacement; cleanup
  stops only owned PIDs.
  Planning and save-only do not run the launcher or contact model services.
  Native sampler, KV, cache and drafting defaults remain in the separate
  runtime, with no Ollama dependency or change to the stock `mlx-vlm` provider.

### Fixed

- Translate explicit Claude Code `output_config.effort` for the exact native
  Bonsai 2/2.5 and Inkling model IDs. Bonsai high/max map to its supported
  `xhigh`; Inkling preserves named levels. Missing fields keep native defaults,
  invalid levels fail before an upstream call, and unrelated models keep their
  previous behavior. No hard thinking-budget or disable guarantee is added.
- Describe Bonsai's supported MLX/GGUF backends in its provider catalog entry.

## [0.7.15] - 2026-12-02

- Validate authenticated gateway request shapes before model routing. Null, arrays, scalars and non-string models return HTTP 400 without crashing the shared process.

## [0.7.14] - 2026-12-02

### Fixed

- Direct keypool requests now stop upstream work when the client disconnects.
  Interrupted forwarded responses close without replaying; concurrent requests
  remain independent. Both proxies use the same lifecycle and stream handling.
- Keypool auth/quota errors no longer accumulate response bodies in memory.
  Intermediate errors drain before rotation; the final status, headers and body
  stream directly to the client. Interrupted discarded errors rotate once.

## [0.7.13] - 2026-11-29

### Fixed

- Dual-source launches fall back to the preferred account if the local proxy exits before reporting its port. Providers that require a pool still report a startup error.

## [0.7.12] - 2026-11-28

### Fixed

- The unified gateway preserves the final upstream 401/402/403/429 response,
  including its error body and `Retry-After`, when no allowed candidate remains.
  OpenRouter's free daily quota errors no longer become a generic local 502.
  Earlier rejected candidates still rotate normally; transport failures retain
  their gateway error behavior, and cancellation never replays a partial response.

## [0.7.11] - 2026-11-28

### Changed

- Bonsai 2.5 prefers the separately installed executable native
  `start_bonsai25_agent_server.sh` launcher, which owns the GGUF backend and
  persisted inference defaults. crouter retains adapter 11439 → native 8081
  and adds no sampler, MTP, KV or native context settings.
- GGUF service reuse requires healthy status `ok`, a `/props.model_path`
  realpath matching the launcher's model declaration, and the exact friendly
  model alias in `/v1/models`. Existing correct MLX services remain reusable,
  and installations without the new launcher retain the old MLX startup path.
  Incompatible occupied ports are rejected; cleanup retains session ownership.

## [0.7.10] - 2026-11-28

### Changed

- Inkling 2 Mini moves to the independent `mlx-vlm` provider. `crouter mlx-vlm`
  defaults to `inkling-2-mini:latest`, with the untagged ID also accepted,
  a static model catalog, a 1M client window and all tiers on the selected ID.
  Native service/adapter identity and session-owned cleanup are retained;
  no Ollama API is required. Sampler/APC/DSpark defaults remain native.
- Remove the Ollama Inkling opt-in route. Old explicit Ollama Inkling commands
  fail before startup and point to `crouter mlx-vlm`. Catalogs and unified
  routes exclude them; hand-typed old namespaced gateway requests are rejected
  before reaching an upstream. Other Ollama profiles
  and Bonsai retain their current behavior. The shared official mlx-vlm 0.8.1
  environment is reused. No real model was loaded for this migration.

## [0.7.9] - 2026-11-28

### Added

- Opt-in official mlx-vlm transport for both Inkling 2 Mini IDs through
  `OLLAMA_INKLING_MLX_VLM=1`: adapter 11440 → dedicated native backend 8082,
  retaining the selected ID, 1M client window and self-routed tiers. The
  separately installed native launcher owns sampling, APC and DSpark defaults;
  crouter passes no inference settings. Existing Ollama behavior remains the
  default for other installations.
- Native and adapter identity checks reject conflicting listeners, reuse
  compatible services without owning them and clean up only session-owned
  PIDs. Planning/save-only paths never start services. Focused offline
  fixtures cover lifecycle, native-default inheritance, tools and streaming.

### Notes

- The dedicated local backend uses unmodified official mlx-vlm 0.8.1 and the
  existing original checkpoint. Inkling Q8 KV is incompatible with this
  version and remains BF16; no real model inference was run for this change.
  This integration is for direct provider launches, not per-model startup
  through `crouter all`.

## [0.7.8] - 2026-11-28

### Added

- Opt-in Qwen3.8 reference-price aliases for Vibe Usage:
  `abliterated-dflash/qwen3.8-27b` and `dflash/qwen3.8-27b`. After native
  Ollama copy setup, `OLLAMA_QWEN38_PRICING_ALIASES=1` resolves the legacy
  IDs to these variant-preserving names, with 256K windows and self-routed
  tiers. Their explicit `:latest` catalog forms normalize to the untagged
  aliases. Other installs keep their existing legacy IDs by default.

### Fixed

- The standard DFlash alias retains the existing named-effort behavior;
  the abliterated alias retains its medium cap. The relay capability marker
  advances to v2 so an older relay is not reused for the new standard alias.

## [0.7.7] - 2026-11-28

### Changed

- Ollama declares the full 262,144-token Claude Code context for
  `qwen3.6-hauhau:35b-a3b-q4_k_p`, matching the saved native model default.
  Model selection, save-only and launch planning retain this exact-model
  window without starting local services.

## [0.7.6] - 2026-11-28

### Changed

- `lib/route-build.js` route context/output ceilings now take the smaller of the declared limit and the account-directory value when both are known. An unknown account limit does not replace a declared ceiling or become a guessed value.

### Fixed

- Antigravity provider declarations now replace the outdated Claude 200K and Neon 524,288-token ceilings. The reviewed local account directory reports a 1,000,000-token context and 128,000-token output ceiling for six Claude 5.5 variants, and a 1,048,576-token context for 21 Gemini variants with outputs of 65,535 / 65,536 / 262,144 tokens. A fixed metadata fixture covers these account-directory bounds.

## [0.7.5] - 2026-11-28

### Added

- Ollama registers exact local model IDs `qwen3.8-abliterated:27b-dflash`
  (declared 262,144-token client window) and
  `qwen3.6-hauhau:35b-a3b-q4_k_p` (declared 131,072-token client window);
  tiers pin to the selected ID through `MODEL_SELF_ROUTE_MODELS`, and native
  Ollama definitions keep sampler/cache/MTP defaults, so crouter injects no
  extra inference settings. Launch with `crouter ollama --model <id>`.
- Bonsai adds `ternary-bonsai-2.5-27b` (declared 262,144-token client
  window) beside the legacy `ternary-bonsai-2-27b` profile. The legacy
  profile uses adapter port 11438 → native port 8000 against the PrismML
  runtime (retained, not owned by crouter); `ternary-bonsai-2.5-27b` uses a
  separate adapter port 11439 → native port 8081. The 2.5 native pack
  resolves under `$BONSAI_DEMO_DIR/models/Ternary-Bonsai-2.5-27B-mlx-2bit`
  (default sibling `Bonsai-demo`); port 8081 `/health` and `/v1/models` must
  identify the pack by realpath before the adapter starts, on-demand native
  startup takes family, size and port only, an already compatible listener is
  reused without owning it, and only session-owned PIDs are stopped at exit.
  `MLX_INHERIT_DEFAULTS=1` inherits native sampler/cache/MTP and keeps the
  selected local model ID. Launch with `crouter bonsai --model ternary-bonsai-2.5-27b`.
  These are direct provider launches only; `crouter all` does not yet perform
  per-model local service startup.

## [0.7.4] - 2026-11-28

### Changed

- `bin/gateway GET /v1/models` now annotates each model row with
  `context_length`, `max_input_tokens` (the Anthropic-compatible alias of the
  same input-side bound) and `max_output_tokens` only when the route carries a
  known, valid limit for that exact model — e.g. 1,048,576 or 262,144 tokens.
  Unknown limits are omitted instead of guessed. Metadata is scoped per
  provider, endpoint, origin, billing surface and credential digest, and is
  never adopted across endpoints, accounts, surfaces or stale directory
  snapshots.
- `lib/route-build.js` includes `modelMetadata` in route JSON, built from
  directory catalog metadata and account-live catalog metadata; declared
  `CONTEXT_TOKENS`/`MAX_OUTPUT_TOKENS`/`MODEL_CONTEXT_OVERRIDES` take
  precedence, and a declared output cap is applied to the primary model.
- `lib/unified.sh` forwards declared context and output limits into unified
  gateway route construction; it still sets no global 1M window, so the
  gateway exposes per-model metadata without forcing every model to a 1M
  context window.

### Fixed

- `.agents/skills/crouter-development/scripts/validate.mjs` now follows the
  in-repo `@AGENTS.md` canonical pointer so `CLAUDE.md` routes to the real
  development skill; the validator and its 24 isolated fixture checks pass
  under `sh` and `dash` (package structure only; live inference not tested).


## [0.7.3] - 2026-11-27

### Added

- `crouter <provider> --plan` previews the resolved model, token bounds,
  effort, tier mapping, and required local services and assets as JSON.
- The home picker uses Enter for one-time launches and Ctrl-S to save the
  default target. Successful Claude Code exits update recent models.
- The home picker supports persistent provider-specific favorites and
  filtering by source. Built-in source configuration has its own menu
  and shows credential status and supported billing surfaces.

### Changed

- Saving, browsing, and direct launches use the same model resolution.
  Ollama selects its relay, local MLX plugin, and effort before startup.
- The model catalog cache now binds reads to the configured endpoint,
  billing surface, and account, with separate handling for stale and
  directory-only models in the home and gateway. Antigravity providers read
  the existing loopback proxy's live `/v1/models` account directory.

### Fixed

- Respect the tighter saved model ceiling in both preview and launch, including headless launches with no user-name environment (`#5`).
- Pin the OpenRouter free Nemotron Super VL output ceiling to its exact route without affecting alternate models (`#6`).

- Align Antigravity Claude test fixtures with the existing 5.5 defaults and
  compatibility aliases; remove the retired GPT-OSS expectation while retaining
  exact model, context, effort, subagent and live-directory assertions.
- Quote literal model-state action names for ShellCheck and remove the installer
  message that referenced the deleted `SHORTCUTS` variable. Installation and
  reinstallation tests now require empty stderr under both sh and dash.
- The unified gateway closes upstream requests and response bodies when a client
  cancels or disconnects, cancels retry waits, and terminates interrupted
  responses without replaying them after headers have been sent.
- Resolve OpenRouter aliases such as `qwen3.8 27b` before saving or launching a
  selection. `--apply-only` saves the canonical ID and reports the same context
  and model-specific effort used at launch. Retired free aliases are refused
  before state changes or authentication.
- Disable Node's default 300s `requestTimeout` / 60s `headersTimeout` in
  `bin/gateway`, `bin/keypool-proxy`, `lib/ollama-heartbeat-proxy.mjs` and
  `lib/anthropic-openai-proxy.mjs` so long-running streams are not cut off, and
  set 30-minute `API_TIMEOUT_MS` / `CLAUDE_STREAM_IDLE_TIMEOUT_MS` /
  `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS` in `providers/openrouter.sh`.

## [0.7.3] - 2026-11-27

### Added

- Ollama: pass a 1,048,576-token client context to Claude Code for the exact
  `inkling-2-mini` and `inkling-2-mini:latest` IDs, with a regression check.

## [0.7.2] - 2026-11-15

### Added

- Allow space-containing model aliases to pass through `resolve_model_id` before
  provider `PRE_START` hook normalization (`DEV-02`).

### Fixed

- Align Moonshot `k3[1m]` context override (`1,000,000` tokens), OpenRouter
  space-separated alias and retired `:free` route handling, canonical
  `DASHSCOPE_API_KEY` migration test, explicit `CROUTER_ALLOW_PAID_FALLBACK=1`
  opt-in in surface/keypool binding tests, and unified cleanup `CLAUDE_BIN` stub
  with the `ac76035` provider contract refresh (`#4`).
- Resolve `realpath` on repository root in `.agents/skills/crouter-development/scripts/validate.mjs`
  for macOS symlinked temporary directories.

### Docs

- Record the verified CI integration baseline (`528a2e1`) and next acceptance
  gaps in the `crouter-development` skill and `docs/development-plan.md`.

## [0.7.1] - 2026-11-09

### Docs

- Add `llms.txt` and `llms-full.txt` following the `llmstxt.org` specification
  and add a generative-engine FAQ section to `README.md`.

## [0.7.0] - 2026-11-08

### Added

- Route providers through `crouter <provider>` or `claude <provider>` (when
  invoked under the `claude` command name), replacing per-provider hyphenated
  `claude-*` shortcuts.
- Add the interactive model workflow (`crouter models <provider> [--list|--refresh|--set <id>]`,
  `crouter <provider> --once`, `crouter <provider> --set-default`, and the
  interactive TTY home picker) and refresh all 36 provider contracts against
  2026-11-07 vendor documentation (`docs/provider-refresh-2026-11-07.md`).

### Changed

- Enforce an explicit paid-fallback boundary (`CROUTER_ALLOW_PAID_FALLBACK=1`)
  between plan and pay-as-you-go API surfaces, standardize one canonical
  `*_KEY_ENV` per surface, require a usable Claude executable on `crouter all`,
  and pass resolved `--model` selections via `ANTHROPIC_MODEL`.

### Fixed

- Quote literal log-size placeholder for ShellCheck compliance.
- Refresh the `crouter-development` workflow skill against current `main`.

## [0.6.4] - 2026-10-31

### Added

- `crouter <provider> --browse` opens an interactive model picker for any
  provider (search, free-only filter, Enter to select): the chosen model is
  saved to provider state with its context, every Claude Code tier routes to
  it, and the session launches with those settings applied.
  `crouter <provider> --model <id>` applies settings for any model directly.
  The catalog is fetched from `MODELS_API_URL` when declared, or probed at
  `BASE_URL/v1/models` for any Anthropic-compatible endpoint; each URL is
  retried up to 3 times with backoff before falling back to the next URL or the
  provider's declared static aliases. Results are persisted to
  `~/.local/state/crouter/models-<provider>.json` and re-used for up to 24 h
  (`--refresh` forces a re-fetch). Add `--apply-only` to persist the model and
  context without launching Claude.
- Unified gateway now retries each candidate up to 2 additional times on 5xx
  server errors and network blips before failing over to the next candidate, so
  transient upstream glitches no longer immediately break a request. 401/402/
  403/429 still fail over immediately (exhausted candidate).
- Add the Claude Code-focused `crouter-development` skill and `DEV-01` roadmap
  entry, plus the desktop `computer-use` skill.

### Fixed

- The model picker no longer shows a missing rate as a zero price. A model
  whose fee cannot be read is displayed as `unknown` instead of `$0.00`, and a
  model with a free input and a charged output is no longer labelled `FREE`.
  A model counts as free only when both sides of the rate are known and zero;
  an entry with no rate at all is free only when its id carries an explicit
  `:free` tier.
- Rates are now read in every shape the provider catalogs use: OpenRouter's
  `prompt`/`completion`, Vercel's `input`/`output`, NagaAI's
  `per_input_token`/`per_output_token`, and Requesty's tiered rows.
- A provider that declares only `BASE_URL` is now probed for its catalog even
  when `CR_MODELS_API_URL` is unset.
- Selecting a model whose context window is unknown now removes the previous
  model's window instead of leaving it behind, so the old window cannot leak
  into the next launch. `crouter run --apply-only` does the same.
- `q` is an ordinary filter character in the picker instead of a quit key. The
  picker reads the terminal as bytes and splits a chunk into keys, so several
  keys in one read, a pasted string, and an escape sequence split across two
  reads are all handled. `Esc`, `Ctrl-C`, EOF, and terminal hangup cancel the
  picker and exit with code `2`.
- `crouter run --browse` no longer starts Claude Code after the picker was
  cancelled. A cancelled selection keeps the previously selected model and
  starts nothing.
- The CI Node syntax check now covers `bin/crouter-models` and
  `bin/openrouter-models`.

## [0.6.3] - 2026-10-23

### Added

- `crouter migrate export <file>` / `import <file>` move configuration, custom
  providers, registered API keys, selected target, remembered models and provider
  environment overrides in a passphrase-encrypted AES-256-GCM/scrypt package.
  Import authenticates and validates before writing, backs up conflicts, rolls
  back failures and never executes imported source. macOS uses Keychain; other
  hosts use a private local credential fallback. Machine-path rebasing is limited
  to explicit path settings; native login/SDK/helper dependencies are reported.
- `crouter migrate verify <file>` checks installed configuration and credential
  values against the encrypted package without executing imported code or
  printing secrets. `import --portable` explicitly avoids Keychain on any host.
- Keychain imports now require exact secret readback and metadata presence;
  a writer that acknowledges a missing/wrong key triggers transaction rollback.

### Changed

- Update local provider configuration, gateway tests, and offline fixtures for
  the DFlash default.

### Fixed

- Decouple the offline test suite from an optional local proxy checkout (`#2`).

### Removed

- Dropped Volcengine Ark support: the `volcengine` (Ark Agent Plan) and
  `volcengine-coding` (Ark Coding Plan) providers, their Keychain/keypool
  services, the Ark documentation/Doubao Search/DataPro/OpenViking MCP assets,
  the related provider-matrix and provider-asset tests, and the provider
  documentation. The Ark Coding Plan key stopped being accepted by the remote
  endpoint, so the providers were retired instead of carried forward.

## [0.6.2] - 2026-10-18

### Added

- Add adversarial stress harness (`test/adversarial-stress-harness.sh`) for
  tiered models and routing contracts.
- Track project-level agent skills and discovery entries under `.agents/`.

### Fixed

- Preserve Ollama system order for verified model templates.

## [0.6.1] - 2026-10-07

### Added

- `crouter add` with no provider opens an interactive picker instead of failing
  on a missing argument. The menu lists the providers that still need a
  credential, numbered, with the same status and auth columns as `crouter list`;
  a number or a name selects one, and an empty answer cancels. A provider with
  both surfaces asks which one to configure before prompting for the secret, and
  the selection then reuses the existing key path unchanged. `crouter add --all`
  widens the menu to every provider for adding or rotating a key.
- Every command explains itself on `-h` / `--help`, including the two that are
  dispatched before the shared helpers load (`app`, `use`) and the ones that
  previously ran work instead of printing usage (`doctor`, `provider`, `remove`,
  `config`, `logs`, `list keys`). `crouter <command> --help` never launches a
  provider or starts a local service.
- Add project Codex `SessionStart` hook, ignore rules, and agent workflow sync.

### Changed

- Retarget the `openrouter` default to `nvidia/nemotron-3-ultra-550b-a55b:free`
  (1,000,000 context, 786,432 auto-compaction, `max` effort) after the previous
  `qwen/qwen3.8-27b:free` slug was retired upstream and began returning 404.
  All tiers share the default model.
- Synchronize provider catalog defaults, tier mappings, and alias pools with
  October 2026 releases: DeepSeek to `deepseek-flash[1m]` (CED architecture
  V4.1-Flash), Z.AI to `glm-5.3[1m]`, DashScope Coding Plan to `qwen3.8-plus`,
  StepFun to `step-5-preview` (1M context), SiliconFlow to
  `Pro/moonshotai/Kimi-K2.7-Code`, Huawei MaaS to `glm-5.3`, Qianfan Team Plan
  to `deepseek-v4-flash`, and Antigravity to `gemini-3.8-flash`.
- Drop the unreferenced `google/gemma-4-26b-a4b-it:free` context override from
  `openrouter`.
- `crouter list` now defaults to launchable providers (`ready`, `local`,
  `native`), hiding `no-key` rows with a summary count; `crouter list --all`
  (`-a`) still shows the entire catalog.
- `crouter doctor` prints an `Environment` block and a `Providers` block whose
  header summarizes totals and problem counts, listing providers needing
  attention first without failing the overview on missing optional credentials.
- `crouter provider show` no longer prints `tokens` after `<unset>` for a
  provider that declares no auto-compaction budget.
- Remove serial costs from the catalog scan by avoiding per-provider `basename`
  subprocesses and running per-provider status checks concurrently.

### Fixed

- Stop local Ollama sessions from wedging on reasoning effort: `providers/ollama.sh`
  declares `OLLAMA_EFFORT_MAX=medium` for `qwen3.8*` selections and the
  heartbeat relay clamps requests to that cap and advertises it in `/health`.
- Fix `crouter logs list` printing every path twice, add a `SIZE / MODIFIED / FILE`
  header, and report empty or missing log directories cleanly.
- Reject mistyped `crouter config` / `crouter logs` subcommands and unexpected
  extra arguments to argument-less forms (`config show`, `config path`,
  `logs list`, `app list`).
- Fix `provider show` exit code, key surface validation, and MCP assets security.

## [0.6.0] - 2026-09-26

### Added

- Add Meta Model API, Requesty, and NagaAI Claude Code Messages routes with
  audited base URLs, Bearer key bindings, model tiers, and context defaults.
  Add Muse Code and Kilo Code to native CLI selection; Muse Code login and
  subscription stay separate from the Meta Model API key route.
- `crouter use <provider|app/name>` saves a validated default target in a
  mode-600 XDG state file. Bare `crouter` and `crouter run [args...]` launch
  that target; `crouter use` shows it and `crouter use --clear` removes it.
- Add documented Fireworks, Vercel AI Gateway, and LongCat Messages API routes,
  plus Claude Code's native Microsoft Foundry backend. API credentials stay
  bound to their own endpoints and header formats.
- `crouter app list` and `crouter app <name> [args...]` launch fourteen official
  coding-agent CLIs through their own authentication, without sourcing
  `config.sh` or routing subscription credentials through crouter providers.
  Cursor uses its current `agent` command with `cursor-agent` as a legacy fallback.
- Add optional `.githooks/pre-push` gate for the offline contract suite.
- Add Volcengine Ark Agent Plan (`volcengine`) and Coding Plan
  (`volcengine-coding`) subscription gateways with session-scoped MCP injection
  (later retired in `0.6.3`).

### Changed

- Align the documented local validation with CI's `sh`/`dash`, ShellCheck,
  Node syntax, and version checks. Document the maintainer's local daily
  fast-forward sync and clarify the narrower optional pre-push hook.

### Fixed

- Make the Keychain diagnostic test self-contained for CI and give the keypool
  cooldown integration test a wider timing window on loaded runners.
- Reinstall now prunes retired `claude-*` shortcuts owned by the current
  checkout, and uninstall removes all owned shortcuts even after a provider is
  removed. Both preserve regular files and links owned by other checkouts.
- Diagnose Keychain credentials with a fresh lookup instead of a permanent
  `.kc-cache`, so external additions and removals appear immediately.
- Make Bash/Zsh completion aware of `config`, `logs`, `provider`, and `list`
  subcommand depth while retaining native app names and avoiding config sourcing.
- Refresh documented provider defaults (MiniMax China, Anthropic/Vercel/302.AI
  Opus 5.5, Xiaomi MiMo 2.6 Pro, DeepSeek `deepseek-flash` fast tier) and remove
  retired Huawei Token Plan aliases.
- Keep Volcengine Agent Plan and Coding Plan credentials strictly bound to their
  own gateways.
- Make targeted provider diagnostics fail on known missing credentials or an
  unhealthy service with actionable next steps while keeping no-argument
  diagnostics as an overview; report native SDK credential chains as unverified.
- Preserve documented Bedrock, Vertex, and Foundry credential paths and Claude
  settings in isolated launches, including unexported `config.sh` assignments;
  forward only explicit cloud model pins and support Foundry Bearer tokens.
- Show only known safe effective settings in `config show`, and redact provider
  environment values, hook commands, literal auth references, and sensitive
  health URLs in `provider show` and targeted diagnostics.
- Preserve piped stdin when launching Claude in the isolated environment,
  remember model selections only for actual Ollama launches, restrict model
  context overrides to exact IDs or colon-terminated families, limit DeepSeek
  image fallback to Anthropic content blocks, and remove incoming transfer
  framing before sending buffered Ollama requests with a calculated
  `Content-Length`.
- Keep Ollama DeepSeek V4 `high`/`max` Anthropic thinking requests intact while
  reporting effective mode honestly, replace DeepSeek image blocks with a
  text-only fallback notice to avoid missing-`mmproj` HTTP 500s, and deliver
  interactive `crouter add` secrets to macOS Keychain via a pty (`expect(1)`)
  so secrets never appear in child process argv.

## [0.5.3] - 2026-08-20

### Added

- Ollama direct sessions now use a dependency-free localhost SSE heartbeat
  relay. It sends one transport-only comment every 60 seconds while a streaming
  upstream response is silent, preventing Claude Code 2.1.237 from cancelling
  healthy multi-minute local tool-call generations. The relay exposes a typed
  health response, forwards request/model events unchanged, survives
  request-local cancellation, and is covered by an offline integration test.

### Changed

- The Ollama provider now defaults to the locally validated
  `deepseek-v4-flash:q8` model with `high` Claude Code effort. Its exact-model
  373,760-token override remains isolated from the 65,536-token fallback used
  by other explicitly selected Ollama models.
- Ollama's heartbeat interval is 60 seconds rather than the initial 15-second
  benchmark workaround, reducing keepalive traffic by 75% while retaining a
  wide margin below Claude Code's observed five-minute idle cancellation.

### Fixed

- The Ollama relay is launched through the repository-relative `ROOT_DIR`
  instead of a machine-specific absolute path. crouter now verifies the relay's
  service identity and stops it only when the current session started it.
- `crouter provider show ollama` now applies the exact-model override for the
  default model, so its displayed 373,760-token context matches real launches.
- README's version badge and `VERSION` metadata now agree on release 0.5.3.
- Provider-matrix and smoke expectations now agree with the already configured
  OpenRouter Nemotron 3 Ultra free default and Antigravity Gemini 3.7 tiered
  catalog; the README and provider audit no longer describe OpenRouter's older
  dynamic free-router contract.

## [0.5.2] - 2026-08-16

### Changed

- `antigravity` provider now defaults to `gemini-3.7-flash-tiered` (the only Gemini 3.7 variant exposed by the account) across all tiers; `gemini-3.7-flash-tiered`, `gemini-3.5-flash-medium`, and `gemini-3.1-pro-low` remain selectable via `--model`.
- README provider catalog updated to reflect the new Antigravity default.

## [0.5.1] - 2026-08-09

### Added

- The repository is now distributed under the MIT License.
- `crouter claude` preserves Claude Code's native `/login`, stored account, and
  OAuth environment resolution; `crouter anthropic` remains the separate
  Anthropic Console API-key route.
- `crouter all --check` prints a redacted, non-networked proof of every configured
  route, candidate surface, auth shape, model-map count, and chosen default.
- User-added Keychain pool entries now live in a mode-600 local registry rather
  than modifying provider source. `crouter add --stdin` supports password
  managers and CI; Keychain input uses Apple's trailing `security -w` prompt
  form so the secret is absent from both crouter and child process arguments.
  Registry metadata changes only after Keychain confirms an add or delete.
- Alibaba Model Studio Token Plan sessions include a namespaced skill for the
  vendor-documented image, video, and speech APIs.

### Changed

- CI now runs on mainline and `codex/**` release branches and checks the
  extensionless shell entry points, all Node entry points, release metadata,
  and every offline test under both `sh` and `dash`.
- The Codex provider documentation now matches its port-19000 health gate and
  current Sol/Terra/Luna tier mapping instead of retaining the obsolete port
  8080 implementation plan.
- Direct and unified proxies cool down candidates after 401/402/403/429 or
  connection failure, honor longer `Retry-After` values, and share one auth,
  header-sanitization, retry, and health implementation.
- Unified default selection prefers an explicit Anthropic API route, then a
  credentialed remote route, before unprobed local static/no-auth proxies.
- DeepSeek now follows its current Claude Code guide: V4 Pro 1M for the default,
  Opus, and Sonnet tiers; V4 Flash for Haiku and subagents; and a 786,432-token
  automatic compaction window distinct from the 1M model context.
- Anthropic subscription OAuth is no longer proxied or included in unified
  routing. The API provider uses `x-api-key`, and its mixed-context catalog no
  longer receives an inaccurate global context override.
- Provider-managed MCPs/plugins remain session-scoped and strict by default;
  `crouter all` uses a strict empty profile to block stale provider tools, and
  the redundant global MiniMax auto-setup script was removed.

### Fixed

- Direct launches now accept an environment-only credential or either one of
  the Plan/API surfaces without requiring every declared Keychain item to
  exist.
- Provider assets are included in clean checkouts and release archives, and a
  failed asset preparation step tears down any proxy started during prelaunch.
- Unified route construction propagates ambiguous or invalid provider errors
  instead of silently omitting the route.
- Local gateway credentials accept both Claude Code authentication headers but
  strip them before forwarding, and launch signal handoff cleans up the Claude
  child, proxy, hooks, and temporary assets exactly once.

## [0.5.0] - 2026-08-08

### Added

- Explicit Token Plan/API key surfaces with per-credential URL, auth header,
  key pool, and tier-model maps; direct and unified routes fail over on
  401/402/403/429 without cross-combining credentials and endpoints.
- Audited domestic providers for Alibaba Model Studio (including Coding Plan),
  Tencent Cloud (including Coding Plan), Baidu Qianfan (personal/team Token
  Plans plus legacy Coding Plan), Huawei ModelArts MaaS, Xiaomi MiMo,
  SiliconFlow, Qiniu AI (enterprise subscription plus API), 302.AI, AIHubMix,
  InfiniAI GenStudio, and PPIO.
- Session-scoped provider MCP/skill profiles for MiniMax, Z.AI, DashScope,
  StepFun, Volcengine, optional Tencent WebSearch, and console-issued Qiniu
  MCP services, plus the official AIHubMix API and PPIO OAuth MCPs. Managed
  profiles use strict MCP isolation and never mutate global Claude
  configuration.
- Offline provider-matrix, surface routing, model-map, native backend, asset,
  lifecycle, and ownership regression tests plus a dated primary-source audit.

### Changed

- MiniMax, Kimi Code, Z.AI, DashScope, DeepSeek, StepFun, and Volcengine now use
  current vendor endpoints/models and the surface contract. MiniMax defaults to
  M3, Kimi to K3 256K, Z.AI to GLM-5.2 1M, DashScope to stable Qwen 3.8 Max,
  and StepFun to Step 3.7 Flash.
- Qianfan now defaults to the current personal Token Plan, isolates the team
  Token Plan as `qianfan-team`, and retains the retired Coding Plan only as
  `qianfan-coding` for existing subscriptions.
- Bedrock and Vertex use Claude Code's native cloud backends instead of local
  third-party proxies and guessed model IDs.
- Anthropic's default Sonnet context is configured at 1,048,576 tokens.
- Antigravity cleanup stops only a gateway started by the current session.
- Local gateway and keypool requests use random per-session client tokens; retry
  budgets reset per request, while HTTP 402 quota exhaustion and HTTP 403
  entitlement rejection trigger failover.
- `crouter all` consumes explicit surface candidates and skips native backends;
  provider MCPs/skills remain a direct-session feature.

### Removed

- Invalid OpenAI and Baichuan providers and the stale `claude-openai` launcher;
  neither vendor documents a directly usable Anthropic Messages base URL.

## [0.4.17] - 2026-08-08

Antigravity lineup refresh + key-mgmt rework + several smaller cleanups
that were sitting in the working tree.

### Added
- **`MODEL_ALIASES` provider contract.** Providers can declare a
  space-separated list of extra model names that are not tier-mapped (no
  opus/sonnet/haiku/subagent slot), but should still surface in
  `crouter provider show <provider>` under an `extras:` line. Selected
  explicitly via `crouter <provider> --model <name>`. Providers that don't
  set `MODEL_ALIASES` are unaffected. Currently used by:
  - `antigravity`: `gemini-3.5-flash-medium gemini-3.1-pro-low`
  - `antigravity-claude`: `gpt-oss-120b-medium`
- **`bin/antigravity-proxy-patch`.** Idempotent sed-based patcher for the
  local `antigravity-claude-proxy` checkout. Adds the `gpt-oss` family
  branch to `getModelFamily()` and extends `isSupportedModel()` so the
  proxy stops rejecting names like `gpt-oss-120b-medium` with
  `Invalid model`. Without this patch the proxy's request validation
  (`server.js`) refuses any non-Claude/Gemini model name even when the
  upstream Cloud Code API serves it.
  Modes: default = apply (no-op if already applied); `--status` reports;
  `--revert` undoes the patch; `--proxy-dir <path>` overrides the
  auto-detected `$ROOT_DIR/antigravity-claude-proxy`.
- **`install.sh` auto-runs the proxy patcher** when the proxy checkout
  exists next to the install, so a fresh `./install.sh` configures GPT-OSS
  support end-to-end. Safe to re-run.
- **`BYPASS_PERMISSIONS` config flag** (`config.example.sh` + `lib/launch.sh`).
  When set to `1`, every `crouter <provider>` launch injects
  `--dangerously-skip-permissions` unless the caller already passed it.
  Default off; documented with a SECURITY warning in config.example.sh.

### Changed
- **Antigravity provider model lineup updated** to match the upstream UI
  (2026-08-08):
  - `antigravity`: `gemini-2.5-flash-*` → `gemini-3.6-flash-{low,medium,high}`
  - `antigravity-claude`: `claude-sonnet-5` / `claude-opus-5-thinking` →
    `claude-sonnet-4-6` / `claude-opus-4-6-thinking`
- **`openrouter` provider** default updated to
  `nvidia/nemotron-3-ultra-550b-a55b:free` (1M context reasoning model);
  `EFFORT=high` since OpenRouter's `reasoning_effort` shares only
  `low|medium|high` with Claude Code's `--effort`.
- **`cmd_provider_show` (bin/crouter)** now prints an `extras:` line under
  the existing aliases block when the provider declares `MODEL_ALIASES`.
- **`README.md`** documents the `MODEL_ALIASES` opt-in, how to invoke the
  extra models via `--model`, and the new `antigravity-proxy-patch` script.

### Fixed
- **`lib/key-mgmt.sh` rewrite** (`_require_keypool` → `_single_key_service`).
  `crouter add` and `crouter remove` now also work for single-key providers
  (`AUTH_MODE=keychain` / `env` with keychain fallback / dual-source
  `API_KEY_REF`). Keypool-mode behaviour is unchanged. Mode-specific error
  copy replaces the old generic "is not in keypool mode" message.
- **`cmd_list_keys` accepts an optional provider arg.** `crouter list
  <provider>` is now shorthand for `crouter list keys <provider>`; with
  no provider it walks every known provider and prints key status,
  including the new dual-source layout (default account via env + api key
  via env/keychain).
- **`crouter run` no longer honours `ANTHROPIC_MODEL` from the shell.**
  The shell export was misleading — `launch.sh`'s `env -i` keeps it out
  of the Claude child anyway, so honouring it only in `cmd_run` produced
  a model the child couldn't introspect. The provider's `MODEL` field is
  now the authoritative default; `--model` is the documented override.

### Upstream
- **PR submitted to `badrisnarayanan/antigravity-claude-proxy`**:
  [pull/362](https://github.com/badrisnarayanan/antigravity-claude-proxy/pull/362).
  Adds the `gpt-oss` family to `getModelFamily()` and `isSupportedModel()`
  upstream. Until it merges, `bin/antigravity-proxy-patch` is the
  supported local fallback.

## [0.4.16] - 2026-08-06

Housekeeping release: no intended change to how any provider launches. The
routes JSON produced by `crouter all` and the environment injected into Claude
Code were diffed before/after and are byte-identical, except for the two
`openrouter` fixes noted below.

### Fixed
- **`crouter uninstall` left dangling symlinks.** The target list was hardcoded
  and missed `claude-anthropic`, `claude-codex`, `claude-ollama`,
  `claude-openai` and `claude-openrouter`. It is now derived from
  `providers/*.sh` exactly as `install.sh` does, so the two stay in sync as
  providers are added.
- **`crouter provider show <name>` failed** with "unknown provider 'show'" — the
  documented three-word form was never handled by the dispatcher. Both
  `crouter provider <name>` and `crouter provider show <name>` now work.
- **`openrouter` context window** was 200,000; the default model's real
  `context_length` is 1,000,000. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` was cutting
  the usable window to a fifth.
- **`:free` billing claim corrected** in the README and the 0.4.15 entry. A
  `:free` model is free only within OpenRouter's daily allowance; beyond it,
  requests keep the `:free` suffix and bill at the underlying paid rate. The
  only hard zero-spend guarantee is a `$0` credit limit on the key
  (openrouter.ai/settings/keys — account-side, not something crouter can set).

### Changed
- **Route/candidate JSON extracted to `lib/route-build.js`.** Four inline
  `node -e '...'` blobs in `bin/crouter` and `lib/auth.sh` collapsed into one
  readable file with subcommands `candidates`, `dual-candidates`, `combine` and
  `default-model`, driven by a documented `CR_*` env contract. The shell still
  owns credential discovery; the JS only owns the JSON shapes.
- **`kc_get()` added to `lib/auth.sh`.** Every Keychain read now goes through
  one helper instead of six copies of
  `security find-generic-password -a "$USER" -s ... -w`.
- **`providers/lib/antigravity-common.sh` moved to `lib/antigravity-common.sh`.**
  It is a shared library, not a provider; `lib/` is where the other shared
  modules live. Both antigravity providers now source it via `$ROOT_DIR/lib/`.
- **`openrouter` no longer pretends to be dual-source.** It declared
  `API_URL`/`API_AUTH_TYPE`/`API_KEY_ENV`/`API_KEY_REF`, which made
  `is_dual_source()` route it through the two-account failover path only for it
  to degrade back to a direct launch. It is now a single surface —
  `AUTH_MODE="env"` resolving `$OPENROUTER_API_KEY` first and the
  `openrouter-api-key` Keychain item second (same order, same Bearer header,
  both paths verified). `crouter list` shows `env` instead of `apikey`.
- **Redundant tier aliases dropped** from `openrouter.sh` and `ollama.sh`, which
  set all four `MODEL_*` aliases to the same value as `MODEL`. `lib/provider.sh`
  already falls back to `MODEL`; the fallback is now documented there.
- **`_AUTH_SCHEME` is reset in `load_provider()`.** It was the one contract
  variable the reset block missed, so it could leak between providers when
  several are loaded in one shell (`crouter doctor`, `crouter all`).
- **New `AUTH_KEYCHAIN_FALLBACK` field for `AUTH_MODE=env`.** Lets a provider
  accept both "export the key" and "store it in the Keychain" without inventing
  a second AUTH_MODE or embedding shell in the provider file. `openrouter`
  migrated from `AUTH_MODE=command` (eval string) to `AUTH_MODE=env` +
  `AUTH_KEYCHAIN_FALLBACK="openrouter-api-key"`.
- **`CONTEXT_TOKENS` documented** in README and CLAUDE.md: it maps to
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; if omitted the variable is not injected
  and Claude Code uses its own default.

### Removed
- **Dead `run_post_stop()`** in `bin/crouter` — never called from anywhere;
  `lib/launch.sh` evaluates `POST_STOP` directly from its exit trap.

## [0.4.15] - 2026-08-05

### Fixed
- **`openrouter` provider double-`/v1` 404 (was causing Claude Code's
  "model may not exist" error).** `BASE_URL`/`API_URL` were
  `https://openrouter.ai/api/v1`; Claude Code appends its own `/v1/messages`,
  producing `.../api/v1/v1/messages` → 404, and model validation against
  `.../api/v1/v1/models` returned an HTML error page → "model may not exist /
  run /model". Now `https://openrouter.ai/api` (no trailing `/v1`), matching
  the README and `anthropic.sh`'s pattern. Verified by a mock-Claude run:
  injected `ANTHROPIC_BASE_URL=https://openrouter.ai/api`,
  `ANTHROPIC_AUTH_TOKEN` (Bearer) set, `ANTHROPIC_API_KEY` empty.

### Changed
- **`openrouter` default model locked to the free tier.** All four tiers
  (`MODEL` + `MODEL_OPUS/SONNET/HAIKU/SUBAGENT`) set to
  `nvidia/nemotron-3-ultra-550b-a55b:free`. ~~Free `:free` models never consume
  account credit; daily free-quota exhaustion returns a 429 rate-limit, not a
  deduction.~~ **Corrected in 0.4.16** — `:free` is only free inside the daily
  allowance; past it, requests bill at the underlying paid rate. Credit-limit =
  0 is an OpenRouter *account* backend setting — set it at
  openrouter.ai/settings, crouter can't toggle it.

## [0.4.14] - 2026-08-04

### Fixed
- **`openai` provider header shape (silent `crouter all` 401 + direct-launch
  both-headers bug).** Added `_AUTH_SCHEME="bearer"` in `providers/openai.sh`
  so `lib/launch.sh:70-78` takes the bearer-only branch (was falling into
  the `*)` both-headers branch and emitting both `Authorization: Bearer` and
  `x-api-key:`). OpenAI's compat Messages API rejects `x-api-key:`. Caught
  by an ultracode audit pass on the 0.4.13 changes.
- **`codex` `CONTEXT_TOKENS` was an order of magnitude low.** Was 272000
  (Codex CLI's per-run cap), should be 1050000 — GPT-5.6 family ships with
  a 1.05M-token context window per icebear's own `src/ollama/bridge.ts`
  context table.
- **`codex` `HEALTH_CHECK_URL`** pointed at `/`; now points at
  `http://localhost:8080/health` (the endpoint icebear actually exposes
  for probes — `src/routes/admin/health.ts`).
- **`test/smoke.sh`** section heading updated — "Dual-source providers"
  no longer lists `openai` (which is single-surface keychain now).

### Added
- **`test/header-shape.sh`** — non-hermetic integration test for providers
  with non-Anthropic auth headers. Captures the headers `crouter openai`
  sends to `api.openai.com` and asserts `Authorization: Bearer` is present
  while `x-api-key:` is absent (OpenAI's compat Messages API rejects
  x-api-key). Skips cleanly when prerequisites are missing (no keychain
  entry, no `nc`, no `python3`). Run locally after editing
  `providers/openai.sh` or `lib/launch.sh`; not part of the default
  `./test/smoke.sh` CI gate.

## [0.4.13] - 2026-08-04

### Added
- **`codex` provider (ChatGPT/Codex 订阅 via icebear0828/codex-proxy).**
  `providers/codex.sh` — backend is `icebear0828/codex-proxy` on
  `http://localhost:8080` (single-process Anthropic↔Codex translation layer,
  OAuth PKCE login). `BASE_URL` per icebear's default port; `AUTH_MODE=none`
  + `EXTRA_ENV` injecting the `pwd` placeholder (Claude Code requires a
  non-empty credential; matches icebear's auto-generated `proxy_api_key` from
  `config-loader.ts`). Models are **not pinned**: only `MODEL="gpt-5.6-terra"`
  as the default, four tier aliases left unset (fallback to `MODEL`, default
  is balanced so no flagship-quota waste), per the 2026-08-04 user
  requirement. The runtime catalog (5.6-sol/terra/luna + 5.5/5.4/5.4-mini +
  5.3-codex-spark + `-high/-low/-fast` suffix variants) is dynamic — verify
  with `GET /v1/models/catalog`. Overrides: `crouter codex <model>`,
  in-session `/model`, or `ANTHROPIC_DEFAULT_*_MODEL` env vars.
  `PRE_START` probes `:8080` and dies with a launch hint when icebear is not
  running (only runs in direct launch; `crouter all` does not execute
  PRE_START — icebear must be kept alive via launchd / `.dmg` for the
  unified gateway).
- **Compatibility launcher `claude-codex`** (installed by `./install.sh`).
- **Planning document `TASKS-chatgpt-provider.md`:** documents the
  evaluation of 8 backend repositories, the rationale for picking icebear
  over the alternatives, the in-flight verification needed to ship
  `codex.sh`, and a 22-entry corrections log from the `/code-review max`
  pass + 8-repository cross-verification.

### Changed
- **`openai` provider reworked to official-API-only.** `providers/openai.sh`
  now targets OpenAI's official Anthropic-compatible Messages API
  (`https://api.openai.com/v1/messages`) as a single credential surface — the
  optional `OPENAI_DEFAULT_URL` org-gateway surface is removed. Models
  updated to the current GPT-5.6 catalog per OpenAI's API docs:
  `gpt-5.6-sol` / `gpt-5.6-terra` (default) / `gpt-5.6-luna` (all 1.05M ctx
  / 128K max out); auth via Keychain service `openai-api-key` (matches the
  `deepseek` house pattern); `EFFORT="high"`.
- **README** documents the new `crouter codex` provider + `claude-codex`
  shortcut, and notes that `openai` is now single-surface keychain-only
  (no longer dual-source).
- **CLAUDE.md** updates the providers list and the dual-source
  enumeration (`anthropic` / `openrouter` only; `openai` is keychain-only).
- **`test/smoke.sh`** asserts `codex` is listed with `none` auth and `openai`
  with `keychain` auth; the dual-source list is narrowed to `anthropic` /
  `openrouter`.

### Fixed
- **`antigravity-claude-proxy` model-cache corruption (local patch, not
  upstream).** `src/cloudcode/model-api.js` had three related bugs that
  caused intermittent `400 Invalid model: claude. Use /v1/models to see
  available models.` errors even when the user's Antigravity account had
  Claude quota fully available (100% unused per the official UI):
  1. `populateModelCache()` would silently overwrite `validModels` with an
     empty Set when `fetchAvailableModels()` returned a partial response
     lacking `claude-*` ids (possible on quota-exhausted endpoints or
     during backend endpoint fallbacks).
  2. On fetch failure, the stale cache was kept intact, so the next request
     would trust a list of ids that the backend may have since disabled.
  3. `isValidModel()` rejected any id absent from cache without fail-open,
     so a single bad fetch poisoned every subsequent Claude request until
     the 24h cache TTL expired.
  Patch (local only — proxy is in `antigravity-claude-proxy/`, which is
  gitignored): keep the existing cache when a fetch returns zero supported
  models; clear the cache on fetch failure so the next call retries; make
  `isValidModel()` fail-open when an id is not in cache (let the upstream
  API validate). Verified end-to-end: `POST /v1/messages` with
  `model: claude-sonnet-4-6` returns a real Claude response (`stop_reason:
  end_turn`, model echoed back as `claude-sonnet-4-6`), and the proxy log
  shows the cache populated with 19 models including `claude-sonnet-4-6`.

## [0.4.12] - 2026-08-04

### Changed
- **`openai` provider reworked to official-API-only.** `providers/openai.sh` now
  targets OpenAI's official Anthropic-compatible Messages API
  (`https://api.openai.com/v1/messages`) as a single credential surface — the
  optional `OPENAI_DEFAULT_URL` org-gateway surface is removed. Models updated to
  the current GPT-5.6 catalog per OpenAI's API docs: `gpt-5.6-sol` /
  `gpt-5.6-terra` (default) / `gpt-5.6-luna` (all 1.05M ctx / 128K max out);
  auth via Keychain
  service `openai-api-key` (matches the `deepseek` house pattern); `EFFORT="high"`.

## [0.4.11] - 2026-08-03

### Added
- **MiniMax auto-MCP wiring.** `crouter minimax` auto-registers the two official MiniMax MCP servers (`minimax-coding` = `web_search` + `understand_image`, `minimax-gen` = `text_to_image` / `generate_video` / `music_generation` / `voice_clone` / `voice_design`) using the official `uvx` method, and installs the `minimax-multimodal-toolkit` skill via the official **Claude Code plugin method** (`claude plugin marketplace add https://github.com/MiniMax-AI/skills` + `claude plugin install minimax-skills`) — but only when a Token Plan key (`codex-minimax-token-plan` in Keychain) is present. All three are registered **globally** (`claude mcp add -s user`, `~/.claude` plugins), never project-scoped. Idempotent; already-registered servers / installed skills are skipped. Gated by `MINIMAX_AUTO_MCP` (default 1) and `MINIMAX_AUTO_SKILL` (default 1) in `config.sh`; set to `0` to disable. Wiring is driven by `providers/minimax.sh`'s `PRE_START` hook → `bin/minimax-mcp-autosetup`. Missing dependencies are auto-installed using the official methods: `uvx` (astral.sh installer) and `mmx-cli` (`npm install -g`), and `mmx auth login` runs automatically with the Token Plan key so the skill is usable immediately. Note: the `mcp==1.9.4` pin on both MCP `uvx` commands is a compatibility workaround (MiniMax's packages import the removed `mcp.server.fastmcp` path under mcp 2.x); it can be dropped once MiniMax pins its SDK dependency.

### Removed
- `bin/minimax-mcp-bridge` (obsoleted by the official-`uvx` auto-wiring above).

## [0.4.10] - 2026-08-03

### Added
- **MiniMax auto-MCP wiring.** `crouter minimax` auto-registers the two official MiniMax MCP servers (`minimax-coding` = `web_search` + `understand_image`, `minimax-gen` = `text_to_image` / `generate_video` / `music_generation` / `voice_clone` / `voice_design`) and installs the `minimax-multimodal-toolkit` skill via the official `uvx` method — but only when a Token Plan key (`codex-minimax-token-plan` in Keychain) is present. Idempotent; already-registered servers / installed skills are skipped. Gated by `MINIMAX_AUTO_MCP` (default 1) and `MINIMAX_AUTO_SKILL` (default 1) in `config.sh`; set to `0` to disable. Wiring is driven by `providers/minimax.sh`'s `PRE_START` hook → `bin/minimax-mcp-autosetup`.

## [0.4.9] - 2026-08-02

### Added
- Three new providers: **`anthropic`** (Anthropic Claude, `https://api.anthropic.com`, default `claude-sonnet-4`), **`openai`** (GPT via OpenAI's Anthropic-compatible `https://api.openai.com/v1/messages`, default `gpt-4o`), and **`openrouter`** (`https://openrouter.ai/api/v1`, default `anthropic/claude-sonnet-4`, with the mandatory empty `ANTHROPIC_API_KEY` in `EXTRA_ENV`).
- **Dual-source auth: default account first, API key as fallback.** `anthropic` and `openai` declare two credential surfaces instead of a single `AUTH_MODE` — `DEFAULT_URL`/`DEFAULT_AUTH_TYPE`/`DEFAULT_TOKEN_ENV`(`_FALLBACK`) for the preferred account and `API_URL`/`API_AUTH_TYPE`/`API_KEY_ENV`/`API_KEY_REF` for the metered key. crouter always spends the default account's included quota first and rotates to the API key on **401/429**. For `anthropic` the default account is the Claude subscription OAuth token (`claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_AUTH_TOKEN`); for `openai` it is an optional self-configured gateway (`OPENAI_DEFAULT_URL` / `OPENAI_DEFAULT_TOKEN`).
- Rotation works in **both** launch paths, not just at start-up: `crouter <provider>` fronts the two surfaces with `bin/keypool-proxy` in the new **candidate mode** (`KEYPOOL_CANDIDATES` JSON, per-candidate URL + header shape), and `crouter all` makes each surface a candidate on the provider's route. With only one surface configured, the direct connection is used and no proxy is started.
- `crouter list` reports `dual` / `apikey` for these providers; `crouter doctor` reports which credentials are actually live (`auth:ok(default+api)`); `crouter provider <name>` prints the full surface layout (URLs, header types, env/keychain names) with no secrets.

### Changed
- `bin/gateway` routes now hold an ordered `candidates[]` array (each with its own `url`, `auth{type,token}` and `extra_env`) instead of a single `auth` object. Failing over on 401/429 is now one mechanism shared by keypool key rotation and dual-source fallback; keypool routes simply list every key as its own candidate.
- `install.sh` derives the `claude-<provider>` compatibility shortcuts from the contents of `providers/`, so adding a provider no longer requires editing the install script. Repo-local `bin/claude-*` symlinks added for `ollama`, `anthropic`, `openai`, `openrouter`.
- Shell completions now offer provider names (and `all`) at the first argument position, not only the subcommand verbs.

### Fixed
- **Auth header shape is no longer guessed.** `lib/launch.sh` used to export *both* `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` with the same value. An Anthropic subscription OAuth token is only valid as `Authorization: Bearer`, so sending it as `x-api-key` gets it rejected. Dual-source providers now set `_AUTH_SCHEME` during resolution and only the matching env var is injected; legacy providers keep the previous both-headers behavior.
- `load_provider()` did not reset `AUTH_KEYS`, `PLUS_URL`, `PLUS_KEYS`, `EFFORT` or any of the new dual-source variables, so values leaked between providers when several were loaded in one shell (`crouter doctor`, `crouter all`). All optional contract fields are now cleared before sourcing.
- `check_auth()` returned "ok" for dual-source providers with no credentials at all (they default to `AUTH_MODE=none`). It now requires at least one usable surface.
- `bin/keypool-proxy` / `bin/gateway` no longer send an empty credential header when a `none`-auth route has no dummy token.

### Verified
- `test/smoke.sh` extended to 29 checks, including a real end-to-end failover run against a mock upstream: the proxy sends `Authorization: Bearer` first, receives 429, then retries with `x-api-key` only and gets HTTP 200 — asserting the exact header sequence `bearer,x-api-key` (never both on one request). The same failover was verified through `bin/gateway`, and all four direct-launch permutations (both surfaces / default only / API key only / none) were checked against a stub `claude` binary.

## [0.4.8] - 2026-08-02

### Fixed
- `crouter all` (unified gateway) was broken for `none`-auth providers (ollama): `build_all_routes` split `EXTRA_ENV` on `;` only, but ollama's `EXTRA_ENV` is newline-separated, so the dummy token came out as `"ollama\nANTHROPIC_API_KEY=ollama"`. The gateway injected that as an invalid multi-line `x-api-key` header and the backend connection returned an empty reply. Now split on both newline and `;`, and forward the full `EXTRA_ENV` set as headers (mirroring `launch.sh`). The ollama catalog is also enriched from `ollama list` so `/model` can list locally-pulled models. Verified end-to-end against real ollama (`qwen3.5:2b`, HTTP 200) and real DeepSeek (`deepseek-v4-flash` via keypool, HTTP 200).

## [0.4.7] - 2026-08-02

### Added
- `crouter all`: a unified gateway that fuses every provider behind one fixed `ANTHROPIC_BASE_URL`. It starts a local Anthropic-protocol router (`bin/gateway`, dependency-free Node) and launches Claude Code against it, so providers can be switched live from inside Claude Code via `/model <provider>/<model>` (e.g. `/model ollama/qwen3.5:2b`). The router serves `GET /v1/models` (combined, namespaced catalog) and `POST /v1/messages` (route by model prefix to the right backend with that backend's own auth; keypool providers still rotate keys on 429). The gateway listens on `127.0.0.1:${CROUTER_GATEWAY_PORT:-18799}` and is reaped when Claude Code exits. The individual per-provider commands remain untouched.

## [0.4.6] - 2026-08-02

### Added
- Added an `ollama` provider (`providers/ollama.sh`) that runs Claude Code against local or cloud open-weight models through Ollama's native Anthropic-compatible Messages API (Ollama v0.14.0+). No translation proxy and no API key are needed — `BASE_URL` points at `http://localhost:11434` and `AUTH_MODE="none"` injects the dummy `ANTHROPIC_AUTH_TOKEN=ollama` (Ollama ignores it) via `EXTRA_ENV`. `PRE_START` verifies the Ollama service is up; `HEALTH_CHECK_URL` enables `doctor` checks. `install.sh` now also links `claude-ollama`. Verified end-to-end with `qwen3.5:2b` on 2026-08-02 (no proxy, no key).

### Changed
- `crouter <provider> <model>` is now shorthand for `--model <model>`: the first bare positional argument before any flag is treated as the model and is stripped from the args forwarded to Claude Code (so `crouter ollama qwen3.5:2b -p "hi"` works, and a flag's value such as `-p "x"` is never misread as the model). Explicit `--model` still wins. Applies to every provider through the shared `cmd_run` dispatch.

## [0.4.5] - 2026-08-02

### Changed
- Deduplicated the four compatibility launchers (`bin/claude-minimax`, `claude-antigravity`, `claude-deepseek`, `claude-antigravity-claude`) into a single shared `bin/crouter-compat` that derives the provider from the invoked name (strips the `claude-` prefix). The four launchers are now symlinks to it, eliminating ~45 lines of duplicated symlink-resolution boilerplate. `install.sh` links each shortcut to `crouter-compat`.

### Internal
- Extracted the cross-provider helper logic out of the ~900-line `bin/crouter` into sourced `lib/` modules with no behavior change: `lib/provider.sh` (provider lookup/load with contract reset), `lib/auth.sh` (keychain state, keypool start/check, health), `lib/key-mgmt.sh` (key add/remove/list + keychain I/O), and `lib/launch.sh` (the `env -i` isolated Claude Code launch, incl. keypool vs direct-auth branches, effort injection, and `EXTRA_ENV`). `bin/crouter` now sources these four modules and drops from ~906 to ~405 lines. Verified equivalent via `test/smoke.sh` and a dedicated launch-env harness (alias/model vars, `EXTRA_ENV`, minimal terminal env, and keypool `keypool-local` creds all match the previous inline code).

## [0.4.4] - 2026-08-02

### Changed
- Renamed the second surface (MiniMax Coding Plan) variables `CODING_BASE_URL` / `CODING_KEYS` to `PLUS_URL` / `PLUS_KEYS`, and the `--surface` value `coding` to `plus`, across the launcher, `providers/minimax.sh`, README, and CLAUDE.md.
- The keypool proxy now orders the plus surface **first** (plus keys + plus URL ahead of the main Token Plan), spending the plus plan's quota before falling back.
- Single-key keypool providers (exactly one `AUTH_KEYS` entry and no `PLUS_KEYS`) auto-degrade: the gateway bypasses the Node keypool proxy and uses the single key directly via keychain auth, avoiding an unnecessary proxy process.

## [0.4.3] - 2026-08-02

### Removed
- Dropped the `start` / `stop` / `forget` / `rotate` subcommands and the per-provider "last used model" memory (`.state/last-model/<provider>`). Model selection now resolves purely from `--model` > `ANTHROPIC_MODEL` env > provider `MODEL`.

## [0.4.2] - 2026-08-02

### Added
- Management subcommands: `provider show`, `config show` / `config path`, `logs list` / `logs tail`, and `uninstall`.

## [0.4.1] - 2026-08-02

### Changed
- Renamed the launcher and its messages from `claude-gateway` to `crouter`. The binary file `bin/claude-gateway` was renamed to `bin/crouter` in a follow-up fix commit that completed the rename (the initial 0.4.1 commit only rewrote the string references).

## [0.4.0] - 2026-08-02

### Added
- Key-management subcommands for keypool providers: `add`, `rotate`, `remove`, `list keys` (Keychain-backed, TTY-entered secrets).

### Fixed
- `crouter <provider> --version` (and `--help`) no longer spins up the Node keypool proxy — auth/proxy startup is bypassed for help/version queries and torn down cleanly.

## [0.3.4] - 2026-08-01

### Changed
- Raised `EFFORT` to `max` (highest reasoning strength) for `deepseek` and `minimax`, matching what each API's `/anthropic` endpoint supports. DeepSeek thinking is ON by default at effort `high` and `max` is its ceiling; MiniMax-M3 supports the `thinking` block (`adaptive`) and `max` drives the deepest budget. Override per session with `claude-<provider> --effort <level>`. Verified `--effort max` injection for both with a mock Claude binary.

## [0.3.3] - 2026-08-01

### Added
- Reasoning effort control: a provider can set `EFFORT` (`low`|`medium`|`high`|`xhigh`|`max`), which the gateway passes to Claude Code as `--effort`. Override per session with `claude-<provider> --effort <level>`; invalid values are ignored with a warning. Defaults: `medium` for `antigravity-claude`/`deepseek`/`minimax`; unset for `antigravity` (Gemini effort is encoded in the model name, e.g. `gemini-3.6-flash-high`).

## [0.3.2] - 2026-08-01

### Added
- Remember last-used model per provider: the gateway stores the primary model chosen via `--model` or `ANTHROPIC_MODEL` in `.state/last-model/<provider>` and replays it on the next launch (precedence: `--model` > `ANTHROPIC_MODEL` env > remembered > provider `MODEL`). Reset with `claude-gateway forget <provider>`. Only the primary model is tracked; in-session `/model` switches inside Claude Code are not persisted.

## [0.3.1] - 2026-07-31

### Added
- Key pool & automatic failover: `AUTH_MODE="keypool"` + `AUTH_KEYS` starts a tiny dependency-free local proxy (`bin/keypool-proxy`) that rotates across multiple API keys on HTTP 429 (quota/rate-limit) or 401 (auth). Switching is transparent mid-session — no Claude Code restart required.
- `providers/minimax.sh` now ships in keypool mode: the Keychain item `codex-minimax-token-plan` is the first pool entry; add more keys via `AUTH_KEYS`, or a separate Coding Plan surface via optional `CODING_BASE_URL`/`CODING_KEYS`.
- Provider-agnostic: any provider can opt into keypool by setting `AUTH_MODE="keypool"` + `AUTH_KEYS`.

### Changed
- In keypool mode, `bin/claude-gateway` launches Claude Code as a child process (instead of `exec`) so the local proxy is torn down cleanly on session exit.

## [0.3.0] - 2026-07-31

### Added
- `deepseek` provider: DeepSeek V4 (Flash/Pro) via the official Anthropic-compatible endpoint `https://api.deepseek.com/anthropic`. No translation proxy required.
- `claude-deepseek` compatibility launcher (joins `claude-minimax`, `claude-antigravity`, `claude-antigravity-claude`).

### Changed
- Renamed the Gemini provider `antigravity-gemini` → `antigravity` so `claude-antigravity` maps 1:1 to the provider (antigravity = Gemini, `antigravity-claude` = Claude).
- Gemini model mapping now uses only `gemini-3.6-flash` with low/medium/high tiers: opus→high, sonnet→medium, haiku→low, subagents→medium.

## [0.2.0] - 2026-07-30

### Added
- bash/zsh shell autocompletion (`completions/crouter.bash` and `.zsh`).
- Offline smoke test (`test/smoke.sh`).
- GitHub Actions CI running `shellcheck` + smoke test on push/PR.

### Changed
- `auth` env mode now reads the token via `printenv` instead of `eval` (no code-injection surface).
- Gateway `stop` uses `SIGTERM` → wait → `SIGKILL` fallback, with an `lsof` availability guard.
- Keychain lookups are cached to avoid repeated `security` calls.
- `cmd_doctor` uses explicit `if/else`; all sourced scripts gained `#!/bin/sh` shebangs.

## [0.1.0] - 2026-07-30

Initial release of the claude-gateway adapter framework.

### Changed

- Replaced the per-provider launcher scripts (`claude-minimax`, `claude-antigravity`, `claude-antigravity-claude`, `start/stop/status-antigravity`) with a single adapter framework: `bin/claude-gateway` + declarative `providers/*.sh`.
- Providers now declare only connection facts (endpoint, models, context, auth mode, hooks); the entry point owns secure key resolution, clean `env -i` launch, and lifecycle subcommands (`list`, `status`, `doctor`, `start`, `stop`).
- All absolute paths removed; the entry point locates the repository through symlink-safe self-resolution. Local overrides live in gitignored `config.sh` (see `config.example.sh`).
- Antigravity providers auto-start the local gateway via a `PRE_START` hook and wait for `/health`.

### Added

- A single directory for the Antigravity proxy, MiniMax launcher, gateway-control scripts, and usage documentation.
- Background start, stop, and health-check commands for the Antigravity gateway.
- A dedicated Antigravity Claude launcher with Claude-specific model aliases and a 200K context window.

### Fixed

- Antigravity start command now runs `npm start` from the proxy source directory.
- Antigravity stop command now targets only the Node process listening on port 18080.
- Antigravity Claude Code sessions now use Gemini's 1,048,576-token context window instead of the gateway fallback of 200,000 tokens.
- MiniMax Claude Code sessions now use MiniMax M3's 1,048,576-token context window instead of the gateway fallback of 200,000 tokens.
- Gemini launcher no longer exposes raw gateway model discovery, preventing Claude models from inheriting Gemini's 1M context configuration.
