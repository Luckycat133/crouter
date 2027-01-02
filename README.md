# crouter

[![CI](https://github.com/Luckycat133/crouter/actions/workflows/ci.yml/badge.svg)](https://github.com/Luckycat133/crouter/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.8.7-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

`crouter` launches Claude Code against audited Anthropic-compatible providers
without copying provider credentials into this repository. It keeps Token Plan
keys, pay-as-you-go API keys, endpoints, auth headers, and model mappings as
separate routing surfaces. It fails over on HTTP 401/402/403/429 without
restarting Claude Code and temporarily cools down an exhausted candidate so
the next request does not immediately spend another retry on it.
When every allowed candidate rejects a request, the unified gateway preserves
the final upstream HTTP status, error body and `Retry-After` header. A daily
quota error remains 429 rather than becoming a misleading local 502.

The original catalog was checked against vendor documentation on 2026-08-08,
updated on 2026-09-26, and refreshed across all 36 provider contracts on
2026-11-07. See [docs/provider-audit.md](docs/provider-audit.md),
[docs/provider-refresh-2026-11-07.md](docs/provider-refresh-2026-11-07.md), and
the full [docs index](docs/README.md) for the source matrix, architecture
contracts, and decisions, plus [llms.txt](llms.txt) /
[llms-full.txt](llms-full.txt) for machine-readable LLM indexes.

Malformed gateway JSON shapes now return HTTP 400 without interrupting other requests.

`VERSION` is 0.8.7. Release history and in-progress changes are recorded in
[CHANGELOG.md](CHANGELOG.md). Offline checks run under both POSIX `sh` and `dash`;
the `crouter-development` skill routing validator and its 24 isolated fixture
checks pass under both `sh` and `dash` (package structure only; live-client and
LLM evaluations were not executed). Live catalog access,
remaining quota, and account entitlement still require the account owner's
credentials and may incur provider charges.

## Table of contents

- [Install](#install)
- [Usage](#usage)
- [Move to another computer](#move-to-another-computer)
- [Native coding-agent CLIs](#native-coding-agent-clis)
- [Provider catalog](#provider-catalog)
- [Token Plan and API key isolation](#token-plan-and-api-key-isolation)
- [Provider MCPs and skills](#provider-mcps-and-skills)
- [Unified gateway](#unified-gateway)
- [Native Bedrock, Vertex, and Foundry](#native-bedrock-vertex-and-foundry)
- [Antigravity and local providers](#antigravity-and-local-providers)
- [Adding a provider](#adding-a-provider)
- [Security](#security)
- [Development](#development)
- [Maintenance and license](#maintenance-and-license)

## Install

```sh
./install.sh
crouter list
```

The installer creates only the `crouter` command. Providers are launched with
`crouter <provider>` (or `claude <provider>` when this script is invoked under
the name `claude`). Set `INSTALL_DIR` to install into a custom directory;
the default is `~/.local/bin`.

Install and uninstall use a private per-directory transaction lock and an
ownership record beside the shortcut. Re-running the installer can repair an
unchanged, recorded shortcut after moving the checkout. An older dangling
shortcut whose ownership cannot be verified is left for you to inspect, not
overwritten. Existing unrelated files and links are preserved. A failed
publication rolls back its verified changes; if an outside modification
prevents safe rollback, the private backup and lock are retained for inspection.
Do not remove an interrupted lock until its saved files and previous shortcut
have been reconciled.

`crouter uninstall -y` removes only the shortcut resolving to this checkout
and its matching installer record, not user configuration or model files.
An explicit `INSTALL_DIR` wins; otherwise the invoked installed shortcut's
directory is used. A direct checkout invocation can use the existing default
or a checked, configured install directory.

Requirements:

- [Claude Code v2.1.280+](https://code.claude.com/docs/en/model-config) for the
  Opus 5.5 preset
- Node.js (for key management, the local keypool and unified gateway)
- macOS Keychain's `security` command when using Keychain credentials
- `uvx` only for the MiniMax Token Plan MCP

`config.sh` is optional and gitignored. The installer creates a checked
mode-600 copy of `config.example.sh` only when no config exists; it never
sources or overwrites an existing config. The launcher checks both its
migration environment and user config before executing either, rejecting
linked, nonregular, untrusted-owner, world-writable, or changed files.
`crouter claude` honors the configured real Claude binary but keeps the
caller's native login environment, not router configuration exports.

To disable a provider locally, add its exact name to the space-separated list in
`config.sh`:

```sh
CROUTER_DISABLED_PROVIDERS='ollama'
```

Disabled providers are hidden from lists and catalogs and cannot start new
sessions. `models --local-json` skips their network discovery and reports an
authoritative empty catalog for them. Model files, tuned parameters and existing
sessions are preserved. Remove a name from the list to enable it again.

## Move to another computer

On the old computer:

```sh
crouter migrate export ~/crouter.crm
```

Install/clone the same or a newer crouter on the new computer, copy the file,
then run:

```sh
crouter migrate import ~/crouter.crm
crouter migrate verify ~/crouter.crm
```

Migration commands request the same passphrase without terminal echo; use at least
12 characters. The mode-600 package uses AES-256-GCM with scrypt and includes
API keys. Keep the passphrase separately from the package. Existing conflicting
files/keys require one replacement confirmation. Import snapshots the complete
destination preimages, writes and reads back an exclusive mode-600 encrypted
rollback backup (bounded to 16 MiB), then stages private file changes before
changing native keys. Files and keys are compared again before publication
and read back before success. A failed import compensates only its own
verified changes, without replacing a later unrelated edit. If compensation
cannot be verified, the encrypted backup and private recovery locks remain
for manual inspection; do not remove those locks blindly. Export and verify
share the checkout's cooperative credential-writer lock when it exists and
reject changed file inventories or selected-model state. Other checkouts,
external Keychain managers, and non-cooperative filesystem editors are not
a distributed transaction.
No migration command sources `config.sh`, executes provider code/hooks, starts
services, or contacts model providers.

The package contains `config.sh`, every provider declaration (including ignored
custom providers), registered key-pool metadata, the persistent selected target,
remembered models and their bound local context/output limits, precisely declared/registered Keychain services, and available
provider-referenced environment values (including endpoint overrides and key
aliases). Credentials remain bound to the original provider, surface, endpoint,
header and model declarations. Missing registered keys or a selected provider
without any available key fail export; unused, unconfigured catalog slots do not.
A locked or denied Keychain read fails rather than silently dropping that key.

On macOS, import restores API keys through the existing Keychain helper; it
requires `security` and `expect`, then reads each key back before accepting the
write. A missing or different value fails the transaction and triggers rollback.
Use `crouter migrate import ~/crouter.crm --portable` to avoid Keychain entirely,
including on macOS. This uses the same ignored,
mode-600 `.state/migration-credentials.json`, used by normal crouter auth and
presence checks. Hosts without Keychain and multiline keys also use this fallback
because the macOS password prompt accepts lines. `crouter remove` removes imported fallback keys;
a successful normal `crouter add` replaces a fallback with its new Keychain key.
Older encrypted packages that contain only a remembered model are normalized to
a model-bound record on import; unrelated destination limits are not reused.
Local paid-fallback authorization is not transferred by model-state migration.
Imported environment values are private, shell-quoted data under `.state/`.
The metadata and generated loader are checked as one record; importing a
package overlays its environment entries without dropping unrelated values
already imported on the destination. Values already exported in the current
shell keep precedence.

`migrate verify` decrypts the package and compares the installed configuration,
providers, key registries, selection/model state, credential values and imported
environment metadata/loader without executing imported code. Missing or
different items, a changed snapshot, or incorrect private file modes produce
a nonzero exit and names only, never secret values. An archive is not itself
a valid import destination; its encrypted bytes are never replaced by the
imported configuration. Use
`verify --portable` after a portable import to keep verification away from
Keychain. This checks local recovery, not remote provider/account access; use
`crouter list` and `crouter doctor <provider>` after reviewing the configuration.

Configuration/provider source is preserved in the encrypted package. Import
rebases only literal known machine-path settings such as `STATE_DIR`,
`CLAUDE_BIN`, and `ANTIGRAVITY_PROXY_DIR`; arbitrary text, credentials, models
and URLs stay unchanged. Source permission switches (including
`BYPASS_PERMISSIONS=1`) are preserved and reported, never silently activated by
migration itself. Before a normal launch, review external paths, custom helper
files, local services, provider hooks and permission settings on the new host.
Dynamic shell assignments cannot be evaluated during capture; unresolved auth
references are listed. For a dynamic/custom state location, pass
`--state-dir /absolute/path` on export or import.

Native CLI/OAuth/browser logins, SDK credential files for AWS/Google/Azure,
password-manager/auth-command outputs, external plugin/helper directories and
installed local models need their own login, installation or transfer. Declared
credential environment values already present in the exporting process are
included; migration never dumps an entire system Keychain or shell profile.

For an agent or password manager, feed the passphrase through stdin (one trailing
line ending is removed):

```sh
password-manager-command | crouter migrate export ~/crouter.crm --password-stdin
password-manager-command | crouter migrate import ~/crouter.crm --password-stdin --yes
password-manager-command | crouter migrate verify ~/crouter.crm --password-stdin
```

`--yes` accepts replacement conflicts after authenticated validation and backup;
it does not start the imported configuration. Passphrases and API keys never
appear in command-line arguments or migration summaries. Migration archives and
their encrypted rollback backups contain secrets: keep them out of Git.

## Diagnostics

`crouter doctor <provider>` exits nonzero when a required credential is known
to be missing, a configured health endpoint is down, or a required local tool
is unavailable. It prints the next configuration or connectivity check to make.
Required Node executables are checked for pooled routing, managed MCP profiles,
and local Node providers. Native Bedrock, Vertex, and Foundry SDK credentials
may be supplied through Claude settings or an external credential chain; doctor
reports `UNVERIFIED` when it cannot establish their status offline. It checks
credential discovery and configured health URLs, not live model entitlement,
and does not start local services. `crouter doctor` alone prints an
`Environment` block and a `Providers` block whose header counts the problems
(`36 total — 24 without a credential, 4 with a failing health check`), listing
affected providers first. Nothing is hidden and a missing optional credential
never fails the overview, so there is no `--all` counterpart here.
Keychain availability is checked fresh for each invocation, so adding or
removing an item outside crouter is reflected on the next diagnostic run.

Every command answers `-h` / `--help` with its own usage, and a help request
never launches a provider, starts a local service, or runs a diagnostic.
Arguments a command does not understand are rejected rather than ignored, so a
mistyped subcommand cannot silently do something else.

`crouter config show` lists normalized effective switches and whether known path
and binary settings are configured, without printing their values. It does not
print `config.sh` source, unknown variables, or credentials, even if a secret was
assigned to a path setting. Use `crouter config path` to locate the file for local
editing and `crouter --version` to check the installed version.

## Usage

```sh
crouter list                       # providers that can run on this machine
crouter list --all                 # the whole catalog, including no-key routes
crouter provider show dashscope
crouter doctor minimax

crouter claude                     # native Claude account login
crouter app list                   # installed coding-agent CLIs
crouter app codex --help           # run Codex with its own login and flags
crouter app muse                   # run Muse Code with its own login
crouter use app/codex              # select Codex for future launches
crouter                            # open the interactive home, or launch the saved target with redirected I/O
crouter use                       # show the selected target
crouter use minimax               # select a Claude Code provider instead
crouter use --clear               # remove the selection
crouter state recover              # inspect and recover an interrupted model-state save
crouter anthropic                  # Anthropic Console API key
crouter minimax
crouter meta                       # Meta Model API key, billed as API usage
crouter requesty                   # Requesty API key
crouter nagaai                     # NagaAI inference API key
crouter dashscope qwen3.7-max
crouter deepseek --model 'deepseek-v4-pro[1m]'

crouter <provider> --browse                    # pick any model in the provider TUI; settings applied, Claude launches
crouter <provider> --model <id>                # launch any provider model with its settings applied
crouter <provider> --browse --apply-only       # pick and save for this provider, without launching
crouter <provider> --model <id> --plan         # inspect the resolved launch plan as JSON
crouter <provider> --model <id> --set-default  # save the model and the default target
crouter <provider> --model <id> --once         # launch once without changing the saved default model
crouter models <provider> --list               # inspect cached/live provider models without launching Claude
crouter models <provider> --refresh            # refresh the provider model directory cache
crouter models --local-json                    # credential-free local model metadata for integrations
crouter openrouter --browse                    # pick from the current OpenRouter catalog
crouter openrouter --model <id>                # launch any OpenRouter model with its settings applied

crouter add                         # pick a provider from a menu
crouter add minimax --surface plan
crouter add minimax --surface api
pass show minimax/plan | crouter add minimax --surface plan --stdin
crouter list keys minimax
crouter remove minimax --surface api --name minimax-api-2

crouter all --check               # redacted route proof, no launch/network
crouter all
```

`crouter list` prints only the providers that can run right now, with a `ready`,
`local`, or `native` status, and ends by counting the ones that still need a
credential. `crouter list --all` prints the full catalog, marking those rows
`no-key`. `crouter add` with no argument offers the unconfigured providers as a
numbered menu; `crouter add --all` widens that menu to every provider, for
adding or rotating a key.

For provider launches, the first bare argument before any flag is a
primary-model override. Remaining arguments are forwarded to Claude Code,
including an explicit `--` end-of-options delimiter and its literal arguments.
The managed defaults are not suppressed by flag-like text after that delimiter.

`crouter use <provider>` selects a provider from `crouter list --all`, while
`crouter use app/<name>` selects a native CLI from `crouter app list`. Bare
`crouter` opens the interactive home when stdin and stdout are terminals. With
either stream redirected, it launches the saved target and passes stdin through.
To pass arguments in a script, select the target on the command line, such as
`crouter minimax -p 'hello'` or `crouter app gemini --help`. These direct launches
leave the saved selection in place.

The selected target is stored as a single mode-600 file at
`${XDG_STATE_HOME:-$HOME/.local/state}/crouter/selection`. If it is missing,
invalid, or points to a removed target, select another target with
`crouter use <provider>` or `crouter use app/<name>`; `crouter use --clear`
removes it.
Model selections use an authoritative per-provider `selection-<provider>.json`
record. Legacy `last-model-*` and `*-context` mirrors remain for compatibility,
but cannot override that record. `--set-default` publishes the exact model,
local limits, and target under one private state lock; readers do not consume a
partially published selection. A delayed browse or successful automatic save
cannot undo a newer explicit model save. Corrupt or linked state is reported
instead of silently selecting a fallback or widening its context window.

If a Node model-state writer was interrupted, `crouter state recover` restores
its journaled preimage only after the recorded writer has exited and the files
still match the interrupted transaction. Interrupted billing-preference recovery
always leaves paid fallback off until explicitly enabled again. It does not reclaim a live writer or
replace unrelated edits. An interrupted shell-only or migration writer has a
separate recovery boundary: inspect its private lock and, for migration, its
encrypted backup before manually reconciling state. Do not remove a lock while
a writer is active. Native app target selection still works without Node.js.

Selection never edits Claude, Codex, Gemini, or other client settings. Native
app launches use each CLI's own authentication and skip `config.sh` and
provider setup.

## Native coding-agent CLIs

`crouter app list` shows which officially documented coding-agent commands are
installed. `crouter app <name> [args...]` executes the selected CLI with its
own authentication and forwards the arguments unchanged. This path skips
`config.sh` and provider setup entirely, so it does not create a proxy, inject
a model, or copy provider credentials into a different service. External
`claude`, `codex`, and IDE settings are not rewritten.

| App name | Executed command | Official CLI documentation |
| --- | --- | --- |
| `claude` | `claude` | [Claude Code](https://code.claude.com/docs/en/cli-usage) |
| `codex` | `codex` | [OpenAI Codex](https://developers.openai.com/codex/cli) |
| `gemini` | `gemini` | [Gemini CLI](https://github.com/google-gemini/gemini-cli) |
| `opencode` | `opencode` | [OpenCode](https://opencode.ai/docs/cli) |
| `copilot` | `copilot` | [GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) |
| `cursor` | `agent` (`cursor-agent` fallback) | [Cursor CLI](https://cursor.com/docs/cli/overview) |
| `kiro` | `kiro-cli` | [Kiro CLI](https://kiro.dev/docs/cli/) |
| `qoder` | `qoder` | [Qoder CLI](https://docs.qoder.com/cli/cli-reference) |
| `kimi` | `kimi` | [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-command.md) |
| `qwen` | `qwen` | [Qwen Code](https://github.com/QwenLM/qwen-code) |
| `amp` | `amp` | [Amp CLI](https://ampcode.com/docs/cli) |
| `vibe` | `vibe` | [Mistral Vibe CLI](https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli) |
| `muse` | `muse` | [Meta Muse Code](https://dev.meta.ai/docs/muse-code) |
| `kilo` | `kilo` | [Kilo Code CLI](https://kilo.ai/docs/code-with-ai/platforms/cli) |

For Claude Code, `crouter claude` remains the existing native-login shortcut.
`crouter app claude` accepts an inherited `CLAUDE_BIN` environment variable;
`CLAUDE_BIN` set only inside `config.sh` applies to `crouter claude`.
`crouter app muse` keeps Muse Code's browser login or `META_API_KEY` in that
client. `crouter meta` instead uses a separately created `MODEL_API_KEY` for
Meta Model API; [Muse Code subscriptions](https://dev.meta.ai/docs/muse-code/subscriptions)
do not cover additional Model API keys.

Provider routing and client selection are separate: `crouter <provider>` uses
that provider's Anthropic Messages contract with Claude Code, while
`crouter app codex` and `crouter app gemini` use those clients' own login and
settings. Codex custom providers currently require the [Responses API](https://learn.chatgpt.com/docs/config-file/config-reference);
Gemini's [custom base URL](https://geminicli.com/docs/reference/configuration/)
still sends Gemini API requests. An Anthropic Messages URL cannot be inserted
into either client as a working provider without a validated protocol adapter.
OpenCode [V2](https://opencode.ai/v2/docs/providers) documents an
Anthropic-compatible adapter, but its configuration differs from V1, so crouter
does not rewrite either version's settings automatically.

## Provider catalog

An empty context means crouter deliberately does not inject a client-side
limit; the selected vendor model or native backend remains authoritative.

| Provider | Billing surfaces | Default model | Context | Managed assets |
| --- | --- | --- | ---: | --- |
| `302ai` | API | `claude-sonnet-5-5` | 1,000,000 | — |
| `aihubmix` | API | `coding-glm-5.1-free` | — | API MCP |
| `anthropic` | Console API key | `claude-sonnet-5-5` | — | — |
| `antigravity` | local proxy | `gemini-3.8-flash` | 1,048,576 | — |
| `antigravity-claude` | local proxy | `claude-opus-5-5` (Medium) | 1,000,000 | — |
| `bedrock` | native AWS credentials | `sonnet` alias | — | — |
| `bonsai` | local MLX / GGUF | `ternary-bonsai-2.5-27b` | 262,144 | — |
| `mlx-vlm` | local official MLX-VLM | `inkling-2-mini:latest` | 1,048,576 | native APC / DSpark defaults |
| `splash` | local native Splash Messages | `inkling-2-mini` | automatic, up to 1,010,000 for Inkling / 262,144 for Qwen | native Splash defaults |
| `songe` | local Songe learning proxy | `hauhau/qwen3.6-35b-a3b` | 262,144 for this Qwen binding | native backend defaults; Songe Quick Dream |
| `llama-cpp` | local llama.cpp GGUF | `inkling-2-mini-unbound-v3` | 524,288 by default, configurable to 1,048,576 | native cache / drafting defaults |
| `codex` | local ChatGPT subscription proxy | `gpt-5.6-sol` | 1,050,000 | — |
| `dashscope` | Token Plan + API | `qwen3.8-max` | 983,616 | Plan media skill + API WebSearch MCP |
| `dashscope-coding` | Coding Plan | `qwen3.7-plus` | — | — |
| `deepseek` | API | `deepseek-flash[1m]` | 1,000,000 | native web search |
| `fireworks` | API | `accounts/fireworks/models/glm-5p3-flash` | — | — |
| `foundry` | native Azure credentials, Bearer token, or Foundry API key | `sonnet` alias | — | — |
| `huawei` | Token Plan + API | `glm-5.3` | 262,144 | — |
| `infini` | GenStudio API | `glm-5.1` | — | — |
| `longcat` | Token Pack + pay-as-you-go on one API key | `LongCat-2.5` | 1,000,000 | — |
| `meta` | Model API key | `muse-spark-1.3` | 1,048,576 | — |
| `minimax` | Token Plan + API | `MiniMax-M3.1-Flash` | 1,000,000 | Plan MCP + CLI skill |
| `moonshot` | Kimi Code membership | `k3.1-pro` | 262,144 | — |
| `nagaai` | API | `claude-sonnet-5` | — | — |
| `ollama` | local Ollama/MLX | `qwen3.8:27b-dflash` | 262,144 for DFlash2; explicit legacy profiles retain their caps | 60s SSE heartbeat |
| `openrouter` | API | `nvidia/nemotron-3.5-super-vl:free` | 1,000,000 | — |
| `ppio` | API | `minimax/minimax-m3.1-flash` | 1,000,000 | cloud OAuth MCP |
| `qianfan` | personal Token Plan + API | `deepseek-v4-pro` | 262,144 | — |
| `qianfan-team` | team Token Plan | `deepseek-v4.1-flash` | 262,144 | — |
| `qianfan-coding` | legacy Coding Plan | `qianfan-code-latest` | 262,144 | — |
| `qiniu` | enterprise subscription + API | `deepseek/deepseek-v4.1-flash` | — | optional managed MCPs |
| `requesty` | API | `anthropic/claude-sonnet-5-5` | — | — |
| `siliconflow` | API | `Pro/moonshotai/Kimi-K2.7-Code` | — | — |
| `stepfun` | Step Plan + API | `step-5-preview` | 1,000,000 | StepSearch MCP + skill |
| `tencent` | personal Token Plan + TokenHub API | `tc-code-latest` | 262,144 | optional WebSearch MCP |
| `tencent-coding` | Coding Plan | `tc-code-latest` | 262,144 | — |
| `vercel` | AI Gateway API key | `anthropic/claude-sonnet-5.5` | — | — |
| `vertex` | native Google ADC | `sonnet` alias | — | — |
| `xiaomi` | Token Plan + API | `mimo-v2.6-pro[1m]` | 1,048,576 | — |
| `z-ai` | Coding Plan + API | `glm-5.3[1m]` | 1,000,000 | vision/search/reader/zread MCPs |

DeepSeek additionally follows its official 786,432-token automatic compaction
threshold; this is kept separate from its 1M maximum context.

OpenAI and Baichuan are intentionally absent. Their official APIs do not expose
an Anthropic Messages base URL that Claude Code can call directly. `codex`
continues to support a ChatGPT subscription through its explicitly documented
local translation proxy; crouter does not mislabel OpenAI's normal API as
Anthropic-compatible.

OpenCode Zen and Cloudflare AI Gateway are documented as deferred candidates in
the [provider audit](docs/provider-audit.md): Zen's Messages authentication
header is not specified clearly enough for an enabled preset, and Cloudflare's
route requires an account-specific URL. The `app` command can still run an
installed OpenCode CLI using its own login.

## Token Plan and API key isolation

Domestic providers use `AUTH_MODE="surfaces"`. Each candidate owns all of the
following together:

- its Token Plan or API key;
- its exact base URL;
- its auth header type (`bearer` or `x-api-key`);
- its per-tier upstream model map.

Keys are never multiplied across URLs. For example, DashScope's plan key stays
on the Token Plan endpoint and maps Opus/Sonnet/Haiku/Subagent to the plan's
Qwen catalog; an API key stays on the pay-as-you-go endpoint and maps the same
logical tiers to the API catalog. Explicit models outside that tier map pass
through unchanged.

Environment credentials take priority, followed by built-in Keychain services
and user-added services in the local key registry:

| Provider | Plan environment variable | API environment variable |
| --- | --- | --- |
| `302ai` | — | `AI302_API_KEY` |
| `aihubmix` | — | `AIHUBMIX_API_KEY` |
| `minimax` | `MINIMAX_TOKEN_PLAN_KEY` | `MINIMAX_API_KEY` |
| `moonshot` | `KIMI_CODE_KEY` | — |
| `z-ai` | `Z_AI_CODING_PLAN_KEY` | `Z_AI_API_KEY` |
| `dashscope` | `DASHSCOPE_TOKEN_PLAN_KEY` | `DASHSCOPE_API_KEY` |
| `dashscope-coding` | `DASHSCOPE_CODING_PLAN_KEY` | — |
| `deepseek` | — | `DEEPSEEK_API_KEY` |
| `stepfun` | `STEPFUN_PLAN_KEY` | `STEPFUN_API_KEY` |
| `tencent` | `TENCENT_TOKEN_PLAN_KEY` | `TENCENT_API_KEY` |
| `tencent-coding` | `TENCENT_CODING_PLAN_KEY` | — |
| `qianfan` | `QIANFAN_TOKEN_PLAN_KEY` | `QIANFAN_API_KEY` |
| `qianfan-team` | `QIANFAN_TEAM_TOKEN_PLAN_KEY` | — |
| `qianfan-coding` | `QIANFAN_CODING_PLAN_KEY` | — |
| `qiniu` | `QINIU_SUBSCRIPTION_KEY` | `QINIU_API_KEY` |
| `siliconflow` | — | `SILICONFLOW_API_KEY` |
| `huawei` | `HUAWEI_TOKEN_PLAN_KEY` | `HUAWEI_API_KEY` |
| `infini` | — | `INFINI_API_KEY` |
| `ppio` | — | `PPIO_API_KEY` |
| `xiaomi` | `XIAOMI_TOKEN_PLAN_KEY` | `XIAOMI_API_KEY` |

Use `crouter provider show <name>` to inspect the URL, auth type, Keychain
service names, and tier maps without revealing secrets.

### Key management

`crouter add` stores the secret in macOS Keychain; registry files contain only service names. The first key fills the
provider's built-in service; subsequent keys get names such as
`minimax-plan-2` in a mode-600 registry under `.state/keypools/`. Provider files
are never edited, so an upgrade cannot overwrite the user's pool. Use `--name`
for a stable service name and `--stdin` with a password manager or CI. The
input must be one nonempty HTTP credential, with or without a final newline;
whitespace or control characters are rejected instead of splitting a key into
multiple candidates. An env-only provider without a declared Keychain fallback
must be configured through its environment, not `crouter add`.

Key operations serialize name allocation, verified Keychain changes and atomic
registry updates within the checkout. An existing service bound to another
surface/provider (or an otherwise unknown existing Keychain item) cannot be
claimed by a new binding. If a native write or metadata commit fails, the
operation verifies compensation before reporting the original state restored.
An interrupted writer or unverifiable rollback leaves the private
`.state/.credential-write.lock` in place for inspection; it is not silently
reclaimed. Inspect Keychain and the indicated registry before retrying, and
only clear the lock once no writer is active and the state is reconciled.
The lock also covers migration imports in this checkout; unrelated checkouts
and external Keychain applications are not coordinated.

Interactive `crouter add` asks once for the provider API key with terminal echo
disabled. With no provider argument it first shows the providers whose
credential is still missing and takes a number or a name; a provider with both
surfaces asks which surface to configure before the key prompt. `crouter add
--all` opens the same menu over the whole catalog, so a key can be added or
rotated for an already-configured provider. crouter stores the secret without
invoking the additional generic password and confirmation prompts from a bare
`security -w`. The value is not written
to shell history, repository files, or logs; it is supplied directly to the
short-lived macOS Keychain command.

For a provider with both surfaces, candidate order is plan environment key,
plan Keychain pool, API environment key, then API Keychain pool. `crouter list
keys <provider>` reports which references exist without printing their values.
A denied Keychain lookup or damaged portable store is unavailable, not absent.
The launcher fails closed instead of assuming a denied plan has no key and
switching to the API surface; `doctor` distinguishes that state from a missing key.

### Failover behavior

Direct launches start a localhost-only proxy for surface providers. It tries
credentials in declaration order and advances on 401/402/403/429 or connection
failure. HTTP 403 is included because some plans report expired or missing
entitlements with that status. A rejected candidate is cooled down for five
minutes by default, or for the upstream `Retry-After` duration when longer.
Set `CROUTER_CANDIDATE_COOLDOWN_MS` to a non-negative millisecond value to
change the floor. Both proxies omit cooling candidates from new requests. If all
candidates are cooling down, they return a local HTTP 503 with `Retry-After`
indicating the earliest expiry, without contacting any upstream. The previous
request still receives its final actual upstream error.
The proxy rewrites only known logical tier models for the active surface and
preserves other model IDs. It is stopped when Claude Code exits.

### Anthropic account and API access

`crouter claude` is a transparent native launch: it preserves Claude Code's
stored `/login` session, `CLAUDE_CODE_OAUTH_TOKEN`, `HOME`, and normal settings,
and injects no provider URL or API credential. `crouter anthropic` is separate
and uses only an Anthropic Console `ANTHROPIC_API_KEY` or the
`anthropic-api-key` Keychain item. Personal subscription OAuth credentials are
not sent through crouter's proxy or unified gateway. This keeps the official
Claude account flow inside Claude Code and prevents API billing from silently
overriding a subscription login.

The older `AUTH_MODE="keypool"` contract remains supported for custom provider
files. Its `PLUS_KEYS` are bound only to `PLUS_URL`; they are no longer combined
with every declared URL.

For DashScope pay-as-you-go, the legacy public domain remains supported. Alibaba
now recommends a workspace-specific prefix; set the complete value, such as
`https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/apps/anthropic`, in
`DASHSCOPE_API_URL`.

Baidu stopped new Coding Plan sales on 2026-07-13. New personal subscriptions
use `qianfan`; enterprise/team subscriptions use `qianfan-team`. The separate
`qianfan-coding` provider remains only for an existing Coding Plan subscription
until its service period ends, so its dedicated key never reaches a Token Plan
or pay-as-you-go endpoint.

Qiniu subscription keys (`sk-plan`) and ordinary API keys use the same host but
remain separate candidates and Keychain pools. To activate MCP services created
in the Qiniu console, set one or more official HTTP-Streamable addresses in
`QINIU_MCP_URLS`; crouter rejects other hosts and injects only the active Qiniu
credential into the temporary session profile.

InfiniAI's Coding Plan was shut down on 2026-06-26. The `infini` provider is
therefore API-only and does not accept obsolete `sk-cp-` plan credentials.

## Provider MCPs and skills

Managed assets are session-scoped. crouter renders a mode-600 MCP
configuration exclusively inside its own mode-700 temporary session directory,
supplies it with `--mcp-config`, and loads provider skills with `--plugin-dir`.
It removes its verified session-owned file/directory on exit, including
interrupted launches; an unexpectedly replaced path is not overwritten or
removed. It never edits `~/.claude.json`, runs `claude mcp add`, or globally
installs a plugin. A configured credential reference alone is not a billing
surface: a plan or API endpoint must actually be declared before that
surface's credential can activate a tool or skill.

By default, `--strict-mcp-config` suppresses user/project MCP definitions for a
managed provider session. This prevents an old provider's tools or credentials
from remaining active after switching plans. crouter-owned plugin names and
skills are namespaced, so provider skills do not collide. Set
`CROUTER_STRICT_PROVIDER_MCP=0` to merge existing MCPs, or
`CROUTER_PROVIDER_ASSETS=0` to disable all managed assets. An explicit Claude
`--mcp-config` overrides the managed MCP file; `--strict-mcp-config` alone
retains the managed file without duplicating the strict flag.

Current profiles:

- MiniMax plan: `minimax-coding-plan-mcp==0.0.5` through `uvx`, plus the
  session-only `minimax-cli` skill using `mmx-cli@1.0.19`.
- Z.AI: `@z_ai/mcp-server@0.1.4` vision plus the official remote web search,
  web reader, and zread MCP endpoints.
- DashScope Token Plan: a namespaced media skill for the official image,
  video, and speech endpoints. The plan credential is supplied only as a
  session environment variable and never placed in command arguments.
- DashScope API: official Model Studio WebSearch MCP. It is omitted when only a
  Token Plan credential is available because that MCP requires the API key.
- Step Plan: official StepSearch (`web_search` and `web_fetch`) and a matching
  session skill.
- Tencent: optional console-issued WebSearch SSE URL. Set the complete
  `TENCENT_MCP_URL`; crouter refuses non-HTTPS or non-Tencent hosts.
- AIHubMix: official API MCP, authenticated with only the active AIHubMix API
  surface credential.
- PPIO: official cloud-management MCP. It uses its own OAuth 2.1 flow rather
  than copying the LLM API key into the MCP profile.

DeepSeek's documented web search is a server-side model tool rather than a
downloadable MCP. Kimi documents how users can add generic MCPs and skills to
Kimi Code CLI, but not a Kimi-owned Claude Code plan package. Those providers, and
every other vendor without a documented plan-specific asset, get an
intentionally empty strict profile. crouter does not invent or install
unofficial packages.

Local packages are pinned and downloaded on demand by their documented package
runner; remote MCPs use their official HTTPS endpoint. Disable all managed
assets with `CROUTER_PROVIDER_ASSETS=0`. To merge rather than replace existing
MCP configuration, explicitly set `CROUTER_STRICT_PROVIDER_MCP=0` and accept
the possibility of duplicate or conflicting tool names.

Switch providers by starting the matching direct session, for example
`crouter minimax` then later `crouter stepfun`. A running Claude Code process
cannot replace its plugin set dynamically.

## Unified gateway

```sh
crouter all --check
crouter all
/model 'deepseek/deepseek-v4-pro[1m]'
/model dashscope/qwen3.7-max
```

Inside a `crouter all` session, `/model openrouter/<id>` sends model traffic
through the configured OpenRouter route. To find a canonical ID, use
`crouter openrouter --browse --apply-only` in another terminal, or pass a
known ID or alias such as `--model 'qwen3.8 27b'` to `--apply-only`. The
command prints the canonical ID and saves it for future direct launches.
Use that ID in the gateway session. Claude Code keeps its launch-time context
and effort settings in gateway mode.

`crouter all` exposes a namespaced `/v1/models` catalog on
`127.0.0.1:${CROUTER_GATEWAY_PORT:-18799}` and uses the same bound candidates
and per-surface model maps. Set `CROUTER_GATEWAY_PORT=0` to use a free port.
Its `/v1/messages` route requires a random
per-session local token. Native Bedrock/Vertex/Foundry routes are excluded because their
SDK signers live inside Claude Code.

Disconnecting or cancelling a request closes either proxy's upstream request
and response, and cancels any pending gateway retry wait. The direct keypool
proxy streams the final auth/quota error without buffering its body. After forwarding response
headers, an upstream interruption closes the client response without replaying
the request on another candidate. This also forwards cancellation to local
proxies such as Antigravity when they support cancelling their own upstream.
Usage already processed by a provider is not undone.

Model catalog and cache. `crouter <provider> --browse` opens an interactive
picker (search, free-only filter, Enter to select) for **any provider**.
The price column displays catalog USD/token rates scaled to one million
tokens. A multi-band quote marked `tiered base` is the zero-threshold
price, not a flat charge. `FREE` and `--list-free` require explicit zero
input/output rates in every declared band, no contradictory or unknown
band, and no additional nonzero or unrecognized pricing component.
Missing, conflicting or unsupported rate/unit data remains unknown.
These are directory hints, not account entitlement or total billing
guarantees.

The catalog uses the declared `MODELS_API_URL` or the provider's `/v1/models`
endpoint. An authenticated directory is bound to the declared inference
origin by default. An intentionally separate directory origin must be set
explicitly in the trusted provider declaration with `MODELS_AUTH_ORIGIN`;
an address alone does not authorize sending that provider's key elsewhere.
`models --current` and `models --help` do not resolve directory credentials.

A 24-hour cache is bound to the provider, directory and inference URLs,
billing surface, and credential identity. Directory reads retain their
12-second total deadline, eight-second request timeout, bounded retries and
10-page limit, with an aggregate 8 MiB response/normalized snapshot ceiling.
An incomplete, oversized, cancelled or older overlapping refresh cannot
replace a newer usable snapshot. An explicit 401/403 also marks that same
scope stale without destroying its offline model data. The picker and home
label same-scope offline data; plans and the gateway do not use stale caps
or rows. The home/plan use declared fallbacks whenever matching a credential
pool would require decrypting Keychain or the active plan/API binding differs.
Directory limits are not transferred to a differently mapped upstream model
or an exact model-specific endpoint. The unified gateway advertises fresh
account-bound entries only when all configured candidates match. A public
directory can also supply catalog-only rows for a matching single-auth or
unauthenticated route, but does not expand a separate Token Plan/API surface.
A directory-only entry has unverified model permissions. Use
`crouter models <provider> --refresh` to refresh a directory.

`crouter <provider> --plan` shows the resolved model, bounds, effort, tier
mapping, and required services and assets before startup. Direct launches
apply the same plan. Fresh, matching catalog limits can tighten the local
configuration. Saving the model retains local limits and revalidates catalog
limits on each launch. In the interactive home, Enter starts the chosen model
once and Ctrl-S saves it and its provider as the default. Ctrl-F adds or
removes a favorite for that exact provider and model. Favorites appear
before recent models. Search words may match separate parts of the model
name, ID, source or declared aliases; Unicode/fullwidth spelling is
normalized for matching only. Page Up and Page Down move by the visible
page size. The current model remains selected while it still matches.
Tab toggles and visibly identifies the free-only filter. Ctrl-R opens
source selection when several sources are configured; choosing a source
or pressing Esc retains the current query and price filter. The picker records
recent use after Claude Code exits successfully. Each new home launch reads the
current local paid-fallback authorization; a stale open home cannot revive a
preference disabled elsewhere. Corrupt or linked preference data fails closed.

All model/source pickers share one terminal input implementation. Pasted text
(including line breaks or control keys) does not confirm a selection; press
Enter or Ctrl-S separately. Esc, EOF and cancellation restore terminal mode.
If another terminal changes the displayed default while the home is open,
Continue asks you to review the refreshed selection rather than starting a
different model. Explicit picker saves also refuse a newer concurrent save
and can be retried from the updated menu.

The old checkout-only `bin/openrouter-models` command forwards to
`crouter models openrouter` (including search, normalized public directory,
and scoped cache). A fresh legacy raw cache can only be shown as an unverified
offline hint for the unchanged official public endpoint; it is never promoted
to a scoped capability cache. The installer still creates only `crouter`.

Home menu 3 configures a built-in source. The source picker shows credential
status and the supported billing surfaces for each configured provider.

`crouter all --check` builds the same configured route graph, prints only redacted
URLs, candidate labels/auth shapes, model counts, and the chosen default, then
exits without starting the gateway or Claude Code. Anthropic becomes the
default only when an explicit Console API key is configured; otherwise a route
with discovered remote credentials is preferred over unprobed local proxies.
The check proves local structure and credential discovery; it cannot prove a
paid account's remaining quota or live model entitlement without making a
billable request.
To omit sources from one unified session, set a space-separated exclusion list,
for example `CROUTER_ALL_EXCLUDE_PROVIDERS=codex crouter all`. Excluded sources
are omitted before credential discovery and do not appear in `/v1/models`.
This does not change direct provider launches or other sessions.
It also does not run provider `PRE_START` hooks or health probes: configured
local routes such as Codex, Antigravity, and Ollama must already be running.

Gateway request retry. The unified gateway retries each candidate up to 2
additional times on 5xx server errors and network blips before failing over to
the next candidate, so transient upstream glitches (OpenRouter 5xx, network
blips) no longer immediately break a request. 401/402/403/429 still fail over
immediately since they mark the candidate as exhausted.

Managed launches use a clean `env -i` environment. The selected endpoint,
credential, model/tier mapping, native backend, and token ceilings cannot
be overwritten by generic provider environment or passthrough declarations.
The launcher transports its validated name/value records into that clean
shell through a private pipe (not command-line arguments), preserving the
original Claude stdin and explicit native deployment pins. Provider-owned
skill credentials take priority over a conflicting generic extra value.

The unified gateway switches model traffic only. Provider MCPs and skills are
fixed when a Claude Code process starts. By default `all` supplies a strict,
empty MCP profile so stale plan tools and credentials cannot cross providers.
An explicit Claude `--mcp-config` flag wins; setting
`CROUTER_STRICT_PROVIDER_MCP=0` keeps the user's existing MCP configuration.
Use `crouter <provider>` when vendor assets, a stored Claude account login, or a
native cloud backend are needed.

## Native Bedrock, Vertex, and Foundry

`bedrock`, `vertex`, and `foundry` use Claude Code's supported native integrations. crouter
does not start a third-party localhost proxy or guess date-suffixed cloud model
IDs.

```sh
AWS_PROFILE=my-profile AWS_REGION=us-east-1 crouter bedrock

ANTHROPIC_VERTEX_PROJECT_ID=my-project \
CLOUD_ML_REGION=us-east5 \
crouter vertex

ANTHROPIC_FOUNDRY_RESOURCE=my-resource crouter foundry
```

Only provider-declared AWS/Google/Microsoft credential and endpoint variables
survive the launcher's isolated `env -i` environment. This includes alternate
AWS credential/config file paths, Google ADC and version-specific Vertex model
regions, and Foundry API keys or `ANTHROPIC_FOUNDRY_AUTH_TOKEN` Bearer tokens.
`CLAUDE_CONFIG_DIR` reaches native backends so their setup wizards can read
settings saved outside `~/.claude`. These values can also be assigned in
`config.sh` without `export`.

Claude Code resolves cloud model aliases itself. crouter passes a deployment or
model pin only when you explicitly set `ANTHROPIC_DEFAULT_*_MODEL` (or
`CLAUDE_CODE_SUBAGENT_MODEL`). In Foundry, set
`ANTHROPIC_FOUNDRY_RESOURCE` for the simplest endpoint setup; its deployment
names are account-specific. `crouter doctor` reports native credentials as
`UNVERIFIED` when SDK or Claude settings cannot be checked offline.

## Antigravity and local providers

Antigravity requires a checkout of
[`antigravity-claude-proxy`](https://github.com/badrisnarayanan/antigravity-claude-proxy).
Set `ANTIGRAVITY_PROXY_DIR` and optionally `ANTIGRAVITY_PORT` in `config.sh`.
crouter starts it only when needed and stops it only if that same session owns
the process; a proxy that was already running is left untouched.

For these two providers, the picker and unified gateway read the existing
loopback proxy's `/v1/models` account directory. Static declarations and old
account caches do not add selectable variants. An unauthenticated/unavailable
proxy yields no model choices; starting a provider still uses the lifecycle
above. `crouter all --check` does not query the directory or start a service.
Argon follows the account's live directory and is not globally blocked. Thinking suffixes such as
`xhigh` and `max` are preserved as returned, without adding tiers that the
account does not offer. Account detection uses metadata, never a test prompt.

With an effort-aware proxy, launch a Gemini family such as
`crouter antigravity --model gemini-4-hydrogen` and use `/effort` inside Claude
Code to switch between levels available to your account. An explicit tier ID
such as `gemini-4-hydrogen-medium` pins the level.

`crouter antigravity-claude` starts Opus 5.5 at Medium. To switch effort in
Claude Code, use `/effort` with an effort-aware proxy. To start Sonnet 5.5,
run `crouter antigravity-claude --model claude-sonnet-5-5`.

Ollama exposes its native Anthropic compatibility endpoint at
`http://127.0.0.1:11434`. The local crouter profile defaults to
`qwen3.8:27b-dflash` through the Ollama relay at port 11435 with `xhigh` effort
and Qwen's native 262,144-token client window. Opus,
Sonnet, Haiku and subagent tiers all use that same model. This model must
already exist in Ollama with its compatible DFlash2 draft attached; selecting
the profile does not download or attach a draft. Claude's `max` and `high`
efforts map to Qwen's maximum `xhigh`; `low` and `medium` remain available.
For this exact model, the relay converts `thinking.type=enabled` to `adaptive`
so Ollama 0.40.6 honors the named effort rather than its boolean-thinking
precedence. An explicit `thinking.type=disabled` remains off. Anthropic
`budget_tokens` is not enforced by Ollama and is removed when converting an
enabled request to adaptive; effort does not change `max_tokens`.

This DFlash2 profile sets the Claude client request fallback to128,000 tokens,
the documented unknown-model software ceiling; an explicit model/user output
limit still wins. This is separate from native model output capability; see
[the local client contract](docs/local-client-output.md). The reasoning effort remains `xhigh`. Configure the
Ollama model with `num_ctx=262144` to match the advertised native window.

The **`splash` provider** connects Claude Code to Splash's native
Anthropic Messages API. It provides the official Inkling 2 Mini checkpoint,
Inkling 2 Mini Unbound v3 Q4_K_M GGUF and the selected HauhauCS Qwen3.6
vision MLX checkpoint, plus Qwen3.8 27B
EigenLabs original-weight and Huihui Abliterated 4bit MLX variants, independently
of Ollama and without the Anthropic-to-OpenAI adapter:

```sh
crouter splash --model inkling
crouter splash --model inkling-unbound
crouter splash --model qwen3.6
crouter splash --model qwen3.8
crouter splash --model qwen3.8-huihui
crouter splash --model qwen4
crouter splash --model inkling --plan
crouter models splash --list
```

New Inkling and Hauhau Qwen3.6 usage records use the readable model names
`inkling-2-mini` and `hauhau/qwen3.6-35b-a3b`. The short commands above and
previous full model IDs remain accepted. Existing backends keep their old
identity until their sessions exit normally; the next launch uses the new
name. Existing Vibe Usage history is not renamed. Its current pricing table
has no supported estimate for these two models, so their reference cost
remains zero; Qwen3.8 pricing identities are unchanged.

Install [Splash](https://github.com/incoai/splash) and configure the existing
local model sources and matching DFlash2 draft directories in ignored `config.sh`.
An interactive direct launch opens Claude Code while the selected backend
loads in the background. A session-owned loopback gate holds requests until the existing
native identity and readiness checks pass. The gate retains its exact lease
and runtime generation; it proves the connected loopback TCP peer belongs to
that registered native process before writing any request bytes, and revokes
its own queued/active requests if the lease or process identity is lost.
Linux uses socket/process evidence from procfs; macOS uses system `lsof`.
Native bodies and streams remain unchanged without replay. A ready backend gets a 250 ms grace period
to supply its actual context; a cold client uses the declared ceiling
provisionally. If the eventual capacity is smaller, the gate returns a clear
503 with a recovery command using `SPLASH_WAIT_FOR_READY=1` to wait for the
actual context on the next launch; it never truncates input. Sampling,
reasoning, memory, context allocation, cache, concurrency and drafting
settings remain Splash's defaults. `-p` / `--print` scripts keep synchronous
readiness, actual context and the direct native URL (with the same checked
lease receipt at handoff, but no ongoing gate for a direct client). Help, version, `--plan`
and `--apply-only` do not start a backend. `crouter all` records distinct native endpoints
for all five models, but does not cold-start their backends. See
[the Splash provider guide](docs/splash-provider.md) for paths, ports,
shared-session ownership and this unified-route limitation.

The Splash Unbound selection binds an existing GGUF model file, required
vision projector and matching official Inkling DFlash2 draft through
`SPLASH_INKLING_UNBOUND_MODEL_FILE`, `SPLASH_INKLING_UNBOUND_MMPROJ_FILE`
and `SPLASH_INKLING_UNBOUND_DRAFT_DIR`. It reports the readable usage ID
`inkling-2-mini-unbound-v3`; unsupported reference pricing remains zero.
Its separate listener defaults to port 11574. `qwen4` (`splash/qwen4-35b-a3b`,
port 11577) accepts either a local MLX checkpoint directory
(`SPLASH_QWEN4_MODEL_DIR`) or a GGUF file (`SPLASH_QWEN4_MODEL_FILE` /
`SPLASH_QWEN4_MODEL_DIR`) with an optional vision projector
(`SPLASH_QWEN4_MMPROJ_FILE`) and `SPLASH_QWEN4_DRAFT_DIR`. The independent Ollama and
llama.cpp Unbound routes remain available.

Local providers also accept user-registered model profiles. Registration
validates local configuration without downloading, loading a model or
changing the default selection:

```sh
crouter models mlx-vlm --add-local my-vision-mlx --source /absolute/models/MyVisionMLX --python /absolute/venvs/mlx/bin/python3 --native-port 8090 --adapter-port 11450
crouter models llama-cpp --add-local my-text-gguf --source /absolute/models/MyText/model.gguf --binary /absolute/bin/llama-server --native-port 8091 --adapter-port 11451
crouter mlx-vlm --model my-vision-mlx
```

Install the compatible backend and weights yourself; model requirements and
custom binary forks still matter. `splash` and `bonsai` accept the same
registration flow, with `--backend mlx-vlm` or `--backend llama-cpp` required
for Bonsai. Unknown limits and effort stay unspecified. Existing tuned
Inkling, Unbound and Bonsai presets remain in force unless explicitly
overridden by a same-ID registry profile. Registration uses checked private
file publication; the catalog and selected launch/save share one registry
revision, so a concurrent replacement requires reselecting rather than
silently borrowing a former preset. See [generic local models](docs/generic-local-models.md)
for optional arguments, configuration and override rules.

Integrations can read the current local catalog without starting a backend:

```sh
crouter models --local-json
```

The schema-1 JSON object contains `version`, an ISO `generatedAt` timestamp,
and `models`. Each model has a canonical provider-prefixed `id` (for example,
`splash/splash/qwen3.8-27b`), `provider` and readable `label`. Optional
`context_length`, `max_output_tokens`, `effort` and `input_modalities` are
included only when exact model settings or local metadata establish them;
`effort` is a configured setting, not a list of supported reasoning levels.
Client output fallback budgets are not reported as model capacities. Declared,
saved and discovered limits are combined for the exact model; known output
capacity never exceeds the final context limit. Explicit input modalities
from different representations of the same canonical model are intersected,
not widened. Unknown or contradictory modality evidence is omitted.

The export includes declared and registered models from `splash`, `llama-cpp`,
`mlx-vlm`, `bonsai`, `ollama`, the configured `songe` proxy and `omlx`;
registered model files need not be mounted.
Ollama discovery uses only loopback `/api/tags` and `/api/show` metadata with
a four-second total network budget. It does not load models, start services,
download weights or resolve credentials. If the tag inventory is unavailable,
malformed or truncated, `incompleteProviders: ["ollama"]` tells consumers to
retain previous Ollama IDs missing from this snapshot. Songe and oMLX use the
same incomplete-provider convention; a missing or unexpected partial-page
result cannot claim a complete inventory. A successful empty inventory is
complete; individual capability lookup failures merely omit unknown metadata.
Ollama's context is taken from valid and mutually consistent `num_ctx` setting
lines, not inferred from architectural maxima. Native inference defaults and
tuned model presets remain unchanged.

Interactive direct launches for `mlx-vlm`, `llama-cpp` and `bonsai` open
Claude Code while their existing startup checks and model loading run in an
owned background worker. A per-session loopback gate holds requests until
the selected native service and adapter pass their original checks, then
forwards the existing transport unchanged without replay. Native inference
defaults, model identity and configured service ports remain unchanged.
`-p` / `--print` stays synchronous; use `CROUTER_LOCAL_WAIT_FOR_READY=1`
for the same behavior interactively, for example:

```sh
CROUTER_LOCAL_WAIT_FOR_READY=1 crouter mlx-vlm
```

Exit stops only that session's gate and worker; the worker runs the original
provider cleanup and preserves reusable services it did not start. See
[local startup behavior](docs/local-fast-entry.md). Ollama retains its
existing service/relay checks and native lazy model loading. Splash keeps
its separate [wait-gate and context contract](docs/splash-provider.md).

Inkling 2 Mini also has an independent **`mlx-vlm` provider**:

```sh
crouter mlx-vlm
# Or choose the exact model ID explicitly:
crouter mlx-vlm --model inkling-2-mini:latest
```

The default is `inkling-2-mini:latest`; `inkling-2-mini` is also accepted.
Both keep a 1,048,576-token client window and all tiers on the selected ID.
The provider uses the Anthropic adapter on 11440 → native service on 8082,
with the built-in model source and no Ollama API dependency. Additional
models come from the local registry. A real installed Ollama
`inkling-2-mini:latest` model can also be selected independently;
`OLLAMA_INKLING_MLX_VLM` is no longer used.

The native launcher is
`$HOME/.local/share/local-llm/inkling-mlx-vlm/start-server.sh`; override its
directory with `INKLING_MLX_RUNTIME_DIR`. Its `model` link identifies the
original local Inkling checkpoint. The local launcher uses Bonsai-demo’s
existing `.venv-vlm`, upgraded in place to official mlx-vlm 0.8.1; there is
no separate Inkling venv. crouter does not download weights or install Python
packages.

Sampling, cache and draft defaults belong to that native backend. The local
setup reuses the original weights and bundled DSpark (block 6: one anchor
plus five proposals), and saves APC enabled with 4 GiB memory, disk caching
disabled and two exact checkpoints. Its model sampling defaults are
temperature1 with explicit top_p1/top_k0, matching the base sampling
documented by the DFlash2 author. **Inkling Q8 KV is incompatible with
this official version; this backend retains BF16 KV.**
`start-server.sh --check` inspects native defaults without loading a model.
Selecting, planning or saving the crouter profile also starts no services;
an interactive direct launch opens Claude while a session-owned worker
starts the native backend only when needed. Requests wait for verified
readiness, and cleanup stops only session-owned processes. A local Claude Code smoke test passed a real
Read tool call, its tool result and an exact nonce answer; the backend reported
3,573 reused prefix tokens. This does not verify quality with a 1M-token input
or a speed comparison against the previous backend. `crouter all` does not
start this backend.

The configured Qwen3.8 DFlash variants, Qwen3.6 Hauhau and Bonsai2.5 now use
Claude Code's supported128,000-token unknown-model client budget too. This is
scoped to their exact IDs/aliases; the Ollama selections use the direct relay
and other Ollama models keep their existing policy. Native Ollama sampling, batch,
context and drafting defaults are inherited, not copied into crouter. See
[the local-model client contract](docs/local-client-output.md).

For the configured Inkling model IDs, crouter sets a Claude Code-specific
output request budget of 128,000 tokens. Claude Code 2.1.332 treats these IDs as
unknown: its default is32,000 and its documented software ceiling is128,000.
This uses that supported ceiling; it does not claim an Inkling model-output
cap or unlimited generation. An explicit model/user `MAX_OUTPUT_TOKENS` wins.
`--plan` keeps unknown model `maxOutputTokens` null and reports the effective
setting separately in `client.outputBudgetTokens` and `client.outputBudgetSource`.
Native model defaults remain independent; explicit client budgets still apply.
See [the client-budget contract](docs/inkling-claude-output.md).

With **Inkling 2 Mini Unbound v3 GGUF** installed in Ollama, launch it with:

```sh
crouter ollama inkling-2-mini-unbound-v3
```

The `:latest` tag selects the same model. crouter declares a 1,048,576-token
window for this ID. The Ollama model owns the inference parameters. Ollama
0.40.19 passed a short Anthropic Messages request with `num_ctx 1048576`,
`num_batch 32`, Q8 KV and the DFlash2 draft at `draft_num_predict 5`.

The separately configured native `llama-cpp` profile remains available:

```sh
crouter llama-cpp
crouter llama-cpp --model inkling-2-mini-unbound-v3
```

`inkling-2-mini-unbound-v3:latest` also normalizes to the untagged ID. The
built-in catalog contains this configured model, with every tier on the
same ID; registry profiles can add other GGUF models. The Anthropic adapter uses 11441 → native llama.cpp on 8085;
there is no Ollama dependency, and `mlx-vlm` keeps the original Inkling model.
The native entry point is
`$HOME/.local/share/local-llm/inkling-unbound-llama/start-server.sh`, or
`$INKLING_UNBOUND_RUNTIME_DIR/start-server.sh`. Its pure `--check` JSON declares
the model file, alias and context. crouter starts it without inference arguments
and inherits its sampler, KV, cache and drafting defaults. Interactive Claude
startup precedes readiness through the session wait gate; `-p` / `--print`
and `CROUTER_LOCAL_WAIT_FOR_READY=1` retain synchronous startup.

The native route defaults to 524,288 tokens. For a native launcher configured
to allocate 1,048,576 tokens, set `INKLING_UNBOUND_CONTEXT_TOKENS=1048576` in
local `config.sh`. A 64 GiB M5 Pro verified the 1M allocation and short
generation with llama.cpp b12823, batch 512 / microbatch 64 and Q8 KV.
Startup requires the
native server's actual per-slot allocation to meet that declaration, health
`ok`, an absolute declared model path whose realpath matches `/props.model_path`,
and the exact friendly alias in `/v1/models`. The check verifies allocation
and identity. Correct existing native/adapter services can be
reused without ownership; incompatible occupied ports are rejected. Only
session-started PIDs are stopped on exit. Catalog reads, `--plan` and
`--apply-only` never execute the launcher or load a model. `crouter all` does
not perform per-model native startup for this provider.

For these exact native Inkling IDs and Bonsai 2.5, explicit Claude Code
`output_config.effort` is translated to the model template. Bonsai 2.5 keeps
`low`/`medium` and maps `high`/`xhigh`/`max` to `xhigh`; Inkling preserves the
named level (`max` is 0.99 in its template). An omitted field keeps native
defaults, and explicit levels override legacy adapter environment defaults.
Invalid levels return 400 before contacting the native server. This does not
add hard thinking-budget enforcement or guarantee that thinking can be disabled.

Two more exact IDs are registered:
`qwen3.8-abliterated:27b-dflash` (declared 262,144-token client window) and
`qwen3.6-hauhau:35b-a3b-q4_k_p` (declared 262,144-token client window);
tiers pin to the selected ID and crouter adds no sampler/cache or MTP
settings beyond what the model stores. Select models with
`crouter ollama --model <id>`.

For Qwen3.8 reference-cost tracking in Vibe Usage, optional native Ollama
aliases keep the variant in the namespace and the standard model basename:

```sh
ollama cp qwen3.8-abliterated:27b-dflash abliterated-dflash/qwen3.8-27b
ollama cp qwen3.8:27b-dflash dflash/qwen3.8-27b
```

After creating both local aliases, set `OLLAMA_QWEN38_PRICING_ALIASES=1` in
this checkout's gitignored `config.sh`. The default is off, so other installs
keep their existing IDs. When enabled, the old IDs resolve to these aliases,
with all tiers pinned to the selected variant and a 262,144-token window.
The two new aliases also normalize their directory-listed `:latest` forms
to the untagged names; other tags are not rewritten.
The Abliterated variant defaults to medium effort, and the standard DFlash
variant defaults to xhigh. The direct Ollama relay uses port 11435.

Vibe's current pricing matcher recognizes the aliases **without `:latest`**
as `qwen3.8-27b`. These are reference API-cost estimates for local use;
creating an alias does not incur an API charge. Historical Vibe rows are not
rewritten. `ollama cp` shares the source manifest/blobs and preserves its
saved parameters; repeat the copy commands after replacing a source model
or changing its saved defaults to refresh the corresponding alias. Creating,
previewing or saving these aliases does not load a model. Actual inference
and subsequent Vibe cloud ingestion must be checked during normal use.

```sh
crouter ollama qwen3.8:27b-dflash
```

The optional Ollama-to-Songe integration was retired in 0.7.28. Version 0.8.2
adds a separate `songe` provider, described below. Qwen DFlash variants keep
the direct Ollama relay.
For Hauhau Qwen3.6 MLX, select the native Splash provider:

```sh
crouter splash --model qwen3.6
```

Direct launch rejects the retired `qwen3.6-hauhau:35b-a3b-mlx` Ollama
selection and its `:latest` form with the replacement command above.
Catalogs filter these IDs, and the unified gateway rejects requests for them.
Use `qwen3.6-hauhau:35b-a3b-q4_k_p` for the direct Ollama GGUF route.
Removing this crouter integration does not uninstall the Songe application
or remove its models or data.

The local Anthropic-to-OpenAI adapter (including MLX, llama.cpp and Songe
routes) translates generation requests, not token counting. An unsupported
`/v1/messages/count_tokens` request returns 404 without running the model.
Tool results must refer to the matching assistant calls; invalid or
unsupported conversation blocks and invalid completion tool batches fail
explicitly rather than silently dropping instructions or inventing tool use.
The adapter preserves native defaults where configured and checks explicit
tool-selection constraints before returning an executable tool batch.
Ollama's native token-counting and non-generation request paths remain
native; only streaming Messages requests use the heartbeat event stream.

An explicitly selected `qwen3.8-27b` retains the MLX adapter at port 11436,
`max` effort and its 262,144-token cap. That preset expects an OpenAI-compatible MLX
server at `10.211.55.2:18080` by default (the existing local VM setup). Set
`MLX_UPSTREAM_HOST` and `MLX_UPSTREAM_PORT` in `config.sh` or your environment
to point it at another server, for example `127.0.0.1:18080`. crouter probes
the selected MLX endpoint before launch and passes that same address to the
adapter. An already running adapter must use the selected upstream; if it
does not, stop it before relaunching.

For a model installed in Ollama, select its exact installed ID explicitly. This
uses Ollama at `127.0.0.1:11434` and does not require the MLX server:

```sh
ollama pull deepseek-v4-flash:q8
crouter ollama deepseek-v4-flash:q8
crouter ollama <other-installed-model>
```

Direct Ollama sessions use a localhost-only transport proxy at
`http://127.0.0.1:11435`. While Ollama is generating a streaming Messages
response, the proxy emits one standards-compliant SSE comment every 60 seconds
so Claude Code does not mistake a healthy multi-minute tool-call generation for
an idle connection. For DeepSeek V4 requests, it preserves Claude Code's
Anthropic thinking request and logs the requested/effective mode, model, and
output ceiling without logging prompt content. Current Ollama releases reduce
this Anthropic path to their unbounded local thinking toggle; they do not yet
provide a token-bounded equivalent of cloud `max`. crouter therefore labels
the effective mode accurately and does not rewrite it into a misleading
2^31-1-token budget. Because this DeepSeek GGUF is text-only, the relay also turns image
blocks produced by Claude Code's `Read` tool into a text fallback notice. This
prevents Ollama's missing-`mmproj` HTTP 500 from terminating the agent and lets
it continue with DOM, console, Canvas, or pixel-statistics inspection. This
fallback is scoped to DeepSeek V4 model IDs; image blocks for other Ollama
models remain unchanged. A proxy started by the current session is stopped
when Claude Code exits; a healthy pre-existing proxy is reused and left
running.

The 373,760-token cap applies only to the exact `deepseek-v4-flash:q8` and
`deepseek-v4-flash` model IDs validated locally. Other explicitly selected
Ollama models retain the conservative 65,536-token fallback unless another
exact override is added to `MODEL_CONTEXT_OVERRIDES`.

`crouter bonsai` is an independent provider for `ternary-bonsai-2.5-27b`
(model alias `bonsai`). It uses a session-owned Anthropic adapter on port
11439 with the native service on port 8081. The declared client context is
262,144 tokens, and the native backend controls the output limit.
When a native service is needed, crouter prefers the installed executable
`$BONSAI_DEMO_DIR/scripts/start_bonsai25_agent_server.sh` (default sibling
`Bonsai-demo`). This native wrapper owns the Bonsai 2.5 GGUF backend and its
persisted sampler, cache, MTP and context defaults. Its `--check` output declares
the expected `model_path` without loading a model. GGUF identity requires
`/health` status `ok`, `/props.model_path` matching that file by realpath, and
`/v1/models` containing the exact `ternary-bonsai-2.5-27b` alias.

Without that wrapper, startup falls back to `scripts/start_mlx_server.sh` with
family `bonsai25`, size `27B` and port `8081`. An existing correct MLX service
also remains reusable after installing the wrapper: `/health.loaded_model` and
`/v1/models` must identify `models/Ternary-Bonsai-2.5-27B-mlx-2bit` by realpath.
Compatible native listeners are reused without ownership; incompatible occupied
ports are rejected, and only session-started processes are stopped at exit.
The adapter runs with `MLX_INHERIT_DEFAULTS=1`, keeping the selected model ID
and leaving inference defaults to the native backend.
Launch with `crouter bonsai`. Local service startup belongs to the direct
provider launch; interactive requests wait at the session gate while it
loads. `-p` / `--print` and `CROUTER_LOCAL_WAIT_FOR_READY=1` wait before
Claude starts. Unified mode expects a running endpoint.

Codex requires `icebear0828/codex-proxy` on port 19000 and a completed ChatGPT
OAuth PKCE login. Its available catalog remains account-dependent.

### oMLX native local provider

`crouter omlx --plan` previews the selected local model without loading it.
`crouter models omlx --list` reads the native local directory, and `crouter omlx`
uses its Anthropic Messages endpoint directly (interactive startup queues
requests until the model is ready). The default `OMLX_URL` is
`http://127.0.0.1:8000`; only an exact credential-free loopback origin is
accepted. Use `OMLX_MODEL` to select an exposed model. Set `OMLX_AUTO_START=0`
to disable all automatic startup; otherwise a configured foreground
`OMLX_START_CMD` or matching local LaunchAgent plist can start a session-owned
child. For multiple simultaneous clients, start oMLX persistently outside
crouter: a private session-owned engine is not reused by unrelated clients or
the unified gateway. Startup retains the default 180s total deadline.

Optional metrics are stored in `${XDG_STATE_HOME:-$HOME/.local/state}/crouter/omlx-metrics/`.
Set `OMLX_METRICS=0` to turn off recording or
`OMLX_METRICS_NO_HARDWARE=1` for log-only telemetry. From this checkout:

```sh
python3 lib/omlx-telemetry.py summary
python3 lib/omlx-telemetry.py summary --model DeepSeek-V4.1-Flash-1214 --csv metrics.csv
python3 lib/omlx-telemetry.py ingest --log /path/to/omlx.log
```

Summary and CSV share the same filtered, chronological request rows without
changing the JSONL ledger. Unknown prompt lengths get a separate bucket. The
cache percentage divides cached tokens by prompt tokens only for requests
where both counts are known and the prompt is nonempty. Speed percentiles
use linear interpolation. A `~` marks a decode estimate based on the reported
rate; for matched MTP events, prefill ends when decoding starts.

Power averages weight observed seconds. A partial window can contribute to an
average, but only fully observed system windows with output contribute to
J/token (sum of joules divided by sum of output tokens). Overlapping requests
each include the entire machine's power during their window, not exclusive
model energy. Re-ingesting the same physical log or an interrupted recorder
does not duplicate committed records. Hardware APIs remain optional on
supported Mac devices.

### Songe learning proxy

```sh
crouter songe --model hauhau/qwen3.6-35b-a3b
crouter models songe --list
crouter models --local-json
```

[Songe](https://github.com/sous-labs/songe) exposes an OpenAI-compatible
learning proxy. crouter starts a session-owned Anthropic adapter in front of
it, preserving the selected Claude model ID and outward usage model name.
The internal Songe alias is a routing detail; it does not rename the model
shown to Claude or usage consumers.

Use the direct `crouter songe` entry (or HAPI's direct local route). Its
adapter has a private session port; `crouter all` does not run that lifecycle.
Keep `songe` in `CROUTER_ALL_EXCLUDE_PROVIDERS` when using the unified gateway.

Configure `SONGE_URL` (default `http://127.0.0.1:7613`) and `SONGE_MODEL` in
your local `config.sh`. The endpoint must be a credential-free HTTP
`127.0.0.1` origin with an explicit port; an invalid origin cannot trigger
remote model discovery. Songe catalogs may publish an internal `id` together
with its native learner `root` and positive `context_length`. crouter resolves
that binding from one bounded service/catalog snapshot, pins the actual
current-user loopback service process across those reads, checks that the
installation has not changed, keeps the native model name in Claude usage,
and uses that model's context limit without increasing a smaller planned
limit. Planning and save-only operations do not contact or load Songe.
Conflicting roots and duplicate public IDs fail instead of selecting a
different learner; passive inventory marks ambiguous rows incomplete.
The legacy `SONGE_UPSTREAM_MODEL` remains available for a configured default
alias.

Each Songe session's adapter binds its own kernel-assigned loopback port,
not an ephemeral port probed and released by a different process.
The original launcher verifies the adapter's registration, birth, public
alias, upstream identity and actual connected health socket. The interactive
wait gate pins each real adapter socket, and the private adapter pins each
real Songe inference socket. A different process repeating the same metadata
or reusing a port cannot receive pending input. A temporary unverifiable peer
is rejected without replay; the same verified process can become reachable
again. A lost local worker or adapter invalidates the interactive gate.
Discovery uses `lsof` (the stock system binary on macOS); Linux uses its
listener lookup and procfs for actual accepted-socket proof. A service with
unverifiable or ambiguous current-user ownership fails startup rather than
being adopted.
Planning and passive catalogs remain separate. Cleanup stops only the
registered child, never the external Songe service, and does not inherit an
unrelated MLX provider's allow-any-model policy. This verifies crouter's
connections to Songe, not the service's own internal model/native socket.

For native Deep Dream, configure Songe's own supported training and adapter
serving backend, leaving `SONGE_SPLASH_MODEL` empty. Each learner owns its base,
calibration, lessons, practice, versions and adapter; crouter neither copies
LoRA between models nor bypasses the quality gate. A recorded conversation,
a trainable calibration, an optimizer test and an accepted learned version
are separate results. A native MLX adapter server can apply a learned adapter;
this does not imply the direct Splash route applies that adapter too.

For the optional **serve-only Splash binding**, set `SONGE_SPLASH_MODEL` to the
native model and either use its exact catalog root binding or set
`SONGE_UPSTREAM_MODEL` to its configured Songe alias. The launcher resolves
the final alias before checking the local TOML and active learner version,
then rechecks the same installation and learner after a cold Splash load.
Missing, redirected or ambiguous active-version metadata is not proof of
serve-only mode and is rejected before exposing a Splash-backed session.
The configured `SPLASH_*_PORT` settings use the same six-port validation as
direct Splash. The runtime window is the intersection of the sealed client
ceiling, known Songe catalog ceilings and actual native Splash capacity; a
native helper cannot widen a smaller Songe limit. `SONGE_PYTHON` and
`SONGE_CONFIG_FILE` select the local config checker. crouter does not install
or globally reconfigure Songe, change other agents' providers, or take over
an unrelated model server.

This Splash binding uses **Quick Dream**: Songe records conversations,
reads user corrections and lasting preferences in idle periods, and adds
published lessons to the system prompt of new sessions. An existing session
keeps its initial lesson block. The default learning thresholds remain
Songe's own; inference settings remain the backend's defaults and existing
model-bound ceilings.

**Deep Dream adapter training and serving through Splash are not enabled by
this binding.** Songe's existing adapter deployment interfaces do not establish
that a trained adapter can be used by the current Splash/DFlash2 server.
This is a serving integration limit, not a claim that the Qwen3.6 architecture
cannot train. Tool errors alone do not become Quick Dream prompt rules;
Songe publishes suitable user corrections and preferences. Recording traffic
does not prove that a lesson has been learned or that later behavior improved.

The contract was checked against [Songe 0.1.0a15](https://pypi.org/project/songe/0.1.0a15/)
and the official [proxy](https://github.com/sous-labs/songe/blob/main/src/songe/proxy.py),
[Quick Dream](https://github.com/sous-labs/songe/blob/main/src/songe/quick.py),
and [upstream](https://github.com/sous-labs/songe/tree/main/src/songe/upstream)
sources on 2026-11-29. Verify capture, lesson publication, real client routing
and usage ingestion separately on your installation.

## Adding a provider

For a provider with distinct billing surfaces:

```sh
PROVIDER_NAME="example"
PROVIDER_DESC="Example Token Plan and API"

BASE_URL="https://plan.example/anthropic"
MODEL="plan-main"
MODEL_OPUS="plan-opus"
MODEL_HAIKU="plan-fast"

AUTH_MODE="surfaces"

PLAN_URL="https://plan.example/anthropic"
PLAN_AUTH_TYPE="bearer"
PLAN_KEY_ENV="EXAMPLE_PLAN_KEY"
PLAN_KEYS="example-plan"
PLAN_MODEL="plan-main"
PLAN_MODEL_OPUS="plan-opus"
PLAN_MODEL_HAIKU="plan-fast"

API_URL="https://api.example/anthropic"
API_AUTH_TYPE="x-api-key"
API_KEY_ENV="EXAMPLE_API_KEY"
API_KEYS="example-api"
API_MODEL="api-main"
API_MODEL_OPUS="api-large"
API_MODEL_HAIKU="api-fast"
```

`BASE_URL` must be the prefix Claude Code can append `/v1/messages` to. Do not
put the full messages path in a provider definition. Leave uncertain context
limits empty instead of guessing. Add an offline contract assertion to
`test/provider-matrix.sh` and record primary sources in the audit document.

## Security

- Real `config.sh`, credentials, logs, and provider account data are ignored.
- Secrets are never printed by `list`, `doctor`, `provider show`, or key-list
  commands.
- `crouter add` reads a key from `/dev/tty` with echo disabled, or from stdin
  when explicitly requested, and stores it in macOS Keychain.
- User-added pool metadata is mode 600 and contains Keychain service names,
  never secret values; provider source files stay immutable.
- Local proxies bind only to `127.0.0.1` and are reaped with the session.
- Local proxies require random per-session client tokens, so a fixed gateway
  port does not expose loaded provider credentials to other local processes.
- `BYPASS_PERMISSIONS=1` is available but unsafe on untrusted repositories.

## Development

```sh
for shell in sh dash; do
  for test_file in test/*.sh; do "$shell" "$test_file"; done
done
sh -n bin/crouter bin/crouter-compat install.sh lib/*.sh providers/*.sh test/*.sh
shellcheck --severity=warning --exclude=SC1007,SC1090,SC1091,SC2034,SC2120 \
  .githooks/pre-push bin/crouter bin/crouter-compat completions/crouter.bash \
  config.example.sh install.sh lib/*.sh providers/*.sh test/*.sh
for file in bin/gateway bin/keypool-proxy bin/crouter-models bin/openrouter-models lib/*.js lib/*.mjs; do node --check "$file"; done
test "$(./bin/crouter --version)" = "crouter $(cat VERSION)"
git diff --check
```

Version is read from `VERSION`. Bash and zsh completions are under
`completions/`; they complete management subcommands at the correct argument
depth without loading `config.sh` or provider declarations.

### Push gate

`.githooks/pre-push` runs every offline test under `sh` and checks Node syntax
before a push. CI also runs the tests under `dash`, ShellCheck, and release
metadata checks. Run the full local validation above before publishing changes.
Enable it once per clone:

```sh
git config core.hooksPath .githooks
```

The suite is offline and hermetic: no credentials, no Keychain entry, and no
network access. Bypass a known-bad push with `git push --no-verify`; CI still
checks the push, so prefer fixing the failures.

### Daily sync

The maintainer's local Codex automation is scheduled for 23:00 Asia/Shanghai.
It checks the current branch and remote, stages only reviewed public source,
tests, and documentation, runs the repository checks, then commits and pushes
to the same remote branch with a normal fast-forward push. It leaves local
credentials, logs, state, ignored files, and unfinished changes alone. The
schedule lives in the local Codex app, so cloning this repository does not
install or enable it.

## Frequently Asked Questions (FAQ / GEO Reference)

### How does crouter differ from LiteLLM or One-API?
`crouter` is designed specifically for CLI coding agents (especially Anthropic Claude Code) as an ultra-lightweight, zero-daemon router written in POSIX shell. While LiteLLM/One-API require heavy Docker/Python runtimes and database configurations, `crouter` runs natively, handles HTTP 401/402/403/429 failover in-flight without restarting Claude Code, and isolates Token Plan keys from pay-as-you-go keys.

### Can I use crouter with Chinese LLMs (DeepSeek, MiniMax, Qwen, Moonshot)?
Yes. `crouter` includes pre-audited provider declarations for 30+ providers, including DeepSeek, SiliconFlow, MiniMax, DashScope (Qwen), Moonshot (Kimi), Baidu Qianfan, Tencent Hunyuan, Zhipu, and OpenRouter.

### How does cooldown work during rate limits (429)?
When a provider returns HTTP 429 or 402, `crouter` immediately fails over to the next candidate provider in your configured fallback chain and applies a temporary cooldown to the exhausted key, preventing wasted retries on subsequent requests.

## Maintenance and license

The project is maintained in
[`Luckycat133/crouter`](https://github.com/Luckycat133/crouter) and distributed
under the [MIT License](LICENSE).
