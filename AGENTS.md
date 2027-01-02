# crouter contributor context

POSIX `/bin/sh` launcher for Anthropic-compatible providers, with dependency-free Node proxies. `bin/crouter` owns dispatch; `providers/` declares provider contracts; `lib/` handles auth, assets and isolated launches. `install.sh` installs only `crouter`; the retired `claude-<provider>` launchers are not generated.

## 产品主线

crouter 只服务 Claude Code：API、订阅、多 Key、本地推理和 App 反代是模型来源，不是要启动的其他客户端。下一版交互优先，让用户从 `crouter` 完成模型选择与账户管理；现有 `app` 入口仅保留兼容，不继续扩展。开发该主线时先加载 [.agents/skills/crouter-development/SKILL.md](.agents/skills/crouter-development/SKILL.md)，按需读取参考与验收；人类开发入口见 [docs/development-plan.md](docs/development-plan.md)。计划中的行为不等于当前版本已实现。

## Boundaries

- Preserve POSIX portability, symlink-safe self-location and the allowlisted `env -i` launch environment.
- Installer and uninstall share `lib/install-state.sh`: a checked private lock, owned shortcut/record, exclusive staged publication, and rollback after readback. A signal is deferred through the current mutation. Preserve unrelated files and interrupted recovery backups. `path-identity.sh` and `config-load.sh` validate real executable paths and the complete configuration pair before code is sourced; never execute a crouter copy as a native CLI or forward router config exports to native Claude.
- Keep each credential bound to its endpoint, auth header and tier model map. Resolve secrets at launch; never log them or store user keys in provider source.
- Shared read-only inspection lives in `lib/process-inspection.js`: bounded stdout/stderr and explicitly bounded read-only helper stdin, monotonic expiry propagated through nested probes, cancel/timeout SIGKILL only the owned inspection child and settle after close/reap. Never make a delayed timer or wall-clock setback authorize an expired socket/status/process result, or let a successful proof timer end a later inference stream. The shared pre-dial pool preserves four physical proofs and 64 live admissions; unified remains 1025ms, registered 1.5s, built-in legacy 3s. Keep cooperative model/session stop semantics and the existing 15s parent stop budget.
- Unified gateway dispatch uses `gateway-helpers.js` to bind the actual exact model target, candidate mapping and cooldown. Never attach a default candidate socket to a different model endpoint; literal own endpoint IDs belong in a Map, and IPv6 URL brackets are not socket hostnames. `gateway-local-peer.js` proves fresh current-user ownership only for the implicit guarded Bonsai socket (or an alias of that socket); distinct explicit endpoints retain precedence. Keep four physical inspectors, 64 live admissions, the two 500ms attempts/25ms retry budget including queue/dial, cancellation and checked child reaping. Do not cache peer evidence or start native services from `crouter all`.
- Built-in Bonsai, Inkling MLX and Inkling Unbound share `legacy-runtime.sh` and `legacy-local-runtime.js`. Prove actual same-user socket and process birth before native/adapter metadata, and do not adopt a competing listener in place of an owned startup child. Only the checked absence/loading result (exit 3) permits a startup/retry; a helper failure is never empty. New child adapters prove each native inference connection, and interactive gates pin their proven adapter generation. A verified compatible borrowed Inkling adapter stays explicitly unmanaged (even if it reports a marker); never signal it or promise its internal native-hop binding. Preserve synchronous direct URLs, native inference defaults and existing polling/status bounds.
- Registry-backed local models use `lib/local-runtime-plan.js`, `lib/local-runtime-lease.js` and `lib/local-runtime-endpoint.js` for canonical plans, exact durable ready receipts and ownership-proved native/adapter HTTP. `lib/local-endpoint.js` shares actual connected socket proof with built-in Splash. The registered MLX adapter verifies its own generation and a live lease before attaching HTTP to a native socket; the interactive gate additionally owns one exact token and cancels only its own streams on revocation. Keep synchronous direct URLs and old adapter release compatibility, do not adopt a prior-version adapter that cannot verify its native connections, and preserve 1.5s/4 MiB per-status limits. `registry-snapshot.js` reads checked bounded regular-file snapshots, never an unchecked pathname.
- Direct Songe binds its startup metadata/learner receipt to one current-user loopback service generation in `songe-endpoint.js`. Shared listener discovery in `local-endpoint.js` is only a candidate; verify every actual connected metadata/native/private-adapter socket before attaching HTTP. Keep the existing 5s/10s/15s metadata limits, private adapter health 1s, 3s bounded inference proof and 4/64 pool. Never adopt a substitute listener that repeats HTTP identity, signal the external service, mutate its learning/configuration, or claim its internal native hop is verified. Passive catalog/planning does not acquire this binding.
- Built-in Splash acquisition/ready receipts are validated by `lib/splash-lease.js`; `lib/splash-endpoint.js` proves the actual connected native socket (Linux procfs, macOS system lsof) before any HTTP writer attaches. Never accept an HTTP-reported PID as kernel ownership or reuse a stale permit after reconnect. Keep exact own-lease revocation independent of siblings, and keep the synchronous checked direct URL distinct from ongoing interactive-gate assurance.
- The local/Splash gate uses `lib/wait-gate-transport.js` for one cancelable FIFO native admission at a time; `lib/splash-session.js` owns readiness, verified parent/worker/adapter identity, and lease cleanup. Never restore a synchronous pending-set drain or use client-side close as proof of server-side cancellation. Preserve the existing startup/owner/stop/transport bounds, 64 live slots, streaming backpressure, and fail-closed no-replay contract.
- Shared HTTP proxy utilities (`readBoundedBody`, `writeJsonError`, `configureLongLivedServer`, header helpers) live in `lib/http-proxy-utils.js` and are re-exported by `lib/proxy-common.js`. Local Messages operation/shape checks live in `lib/local-message-protocol.js`; the OpenAI adapter shares conversation conversion in `lib/anthropic-openai-request.js` and checked tool-batch commit in `lib/anthropic-openai-tools.js`. Do not replace unsupported operations, malformed history or invalid tool batches with successful generation. Keypool token collection lives in `lib/auth-pool.sh`; migration storage helpers live in `lib/migration-store.js`, and checked migration publication/compensation lives in `lib/migration-transaction.js`. The local profile registry uses `lib/local-profile-store.js` for bounded publication and revision checks.
- `crouter claude` retains native account/login behavior; native Claude account subscription credentials must not enter provider proxies or the unified gateway. Explicitly authorized App reverse-proxy sources keep their own authentication boundary.
- Home, catalog picker and the checkout-only OpenRouter compatibility entry share `lib/model-picker.js`. Pasted controls never confirm an operation; cancellation reaps the owned reader and restores TTY mode. Use `interactive-child.js` for bounded read-only inventory capture and checked current-choice revisions for delayed explicit saves. Do not mistake displayed catalog hints for validated account access.
- Managed MCP files are temporary, mode `0600`, and deleted at exit. Skills/assets are session-scoped and namespaced. Cleanup stops only processes started by that session.
- oMLX native metadata must stay on its exact credential-free loopback origin. `omlx-models.js` shares directory row normalization; `omlx-metadata.js` checks health identity and private startup reservations. Never treat a session-owned engine as an external persistent service. Its telemetry uses `omlx_metrics.py`, `omlx_log_tail.py` and `omlx_metrics_store.py`: complete log records, attributed metrics, observed power coverage and durable append-only dedup. Cloud tests stub hardware.
- For auth, routing, lifecycle or provider changes, read [provider and proxy contracts](docs/agent-architecture.md). Provider facts and source provenance live in [provider-audit.md](docs/provider-audit.md); recheck primary sources before changing an audit date.
- Antigravity uses a separately installed proxy; [lib/antigravity-common.sh](lib/antigravity-common.sh) resolves its directory. Read that installation's own instructions before changing it; the optional ignored `antigravity-claude-proxy/` checkout is not bundled here.

## Commands and release

Use focused offline tests for the affected behavior. Before release, run every `test/*.sh` under both `sh` and `dash`; the legacy smoke test alone is insufficient. Run from an isolated checkout, propagate TEST_SHELL and retain failures. Syntax checks must visit each file, not pass later filenames as shell positional arguments.

```sh
failed=0
for shell in sh dash; do
  for test_file in test/*.sh; do
    TEST_SHELL="$shell" "$shell" "$test_file" || failed=1
  done
  for file in bin/crouter install.sh lib/*.sh providers/*.sh test/*.sh; do
    "$shell" -n "$file" || failed=1
  done
done
test "$failed" -eq 0 || exit 1
shellcheck --severity=warning --exclude=SC1007,SC1090,SC1091,SC2034,SC2120 \
  .githooks/pre-push scripts/check-node-syntax.sh bin/crouter completions/crouter.bash \
  config.example.sh install.sh lib/*.sh providers/*.sh test/*.sh || exit 1
sh scripts/check-node-syntax.sh || exit 1
for f in test/*.test.js; do
  [ -f "$f" ] && node --test "$f" || exit 1
done
py_files=""
for f in lib/*.py test/*.py; do
  [ -f "$f" ] && py_files="$py_files $f"
done
[ -z "$py_files" ] || python3 -m py_compile $py_files || exit 1
./bin/crouter --version || exit 1
git diff --check
```

`VERSION` is the only runtime version source. Keep the README badge and newest CHANGELOG release aligned; retain `Unreleased` for pending changes and order published releases newest first. Install with `./install.sh`; command usage belongs in [README.md](README.md).

## 项目技能与接续提示

从[项目 Skill 表](.agents/SKILLS.md)按任务选择入口。Codex SessionStart 使用[静态项目规则](.agents/rules/project-context.md)的正文。钩子的工作区范围和客户端信任说明见[钩子说明](.codex/hooks/README.md)。
