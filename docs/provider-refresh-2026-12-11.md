# Provider refresh — 2026-12-11

基线：`5d42601ea473e797f9d64c6de4674fb77e54b37d`。核查全部 41 个 provider：更新 24 个远端声明参数，4 个远端声明（`qianfan-coding`、`tencent-coding`、`qiniu`、`siliconflow`）经核对无变化仅更新审查日期，13 个本地/原生声明（`antigravity`、`antigravity-claude`、`bedrock`、`bonsai`、`codex`、`foundry`、`gemini-web`、`llama-cpp`、`mlx-vlm`、`ollama`、`songe`、`splash`、`vertex`）保留实际部署与本地运行时契约。

## 证据与边界

本次审查基于 2026-12-11 当日的厂商一手文档与公开 `/v1/models` 目录（`requesty`、`vercel`、`nagaai`、`openrouter`），未使用真实 Key、登录会话或付费推理。机器可读审查记录见 [provider-review-2026-12-11.json](provider-review-2026-12-11.json)，离线配置基线见 `test/fixtures/provider-config-2026-12-11.json`。

| Provider | 状态 | 本次依据与决策 |
| --- | --- | --- |
| `302ai` | updated | [来源](https://302.ai/product/detail/claude-fable-5-2)；Upgrade claude-fable-5-1 to verified hyphenated claude-fable-5-2; retain claude-sonnet-5-5 / claude-opus-5-5 / claude-haiku-5-5. |
| `aihubmix` | updated | [来源](https://docs.aihubmix.com/en/blogs/free-ai-models)；Upgrade free coding default to live-verified coding-glm-5.4-free and refresh free seeds against live /v1/models (retiring unlisted gpt-5.5-free, gpt-4.1-free, step-3.5-flash-free, xiaomi-mimo-v2-pro-free). |
| `anthropic` | updated | [来源](https://platform.claude.com/docs/en/models/overview)；Replace claude-fable-5-1 with claude-fable-5-2 in MODEL_ALIASES; keep claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 and native context authority. |
| `antigravity` | retained (local/native) | [来源](https://github.com/Luckycat133/crouter/blob/fdcaf9120b9b4d0bb6c811d0ce75f935435e754d/providers/antigravity.sh)；保留 Gemini 3.8 本地映射与生命周期；目录从正在运行的反代读取，浏览不会启动反代。 |
| `antigravity-claude` | retained (local/native) | [来源](https://github.com/Luckycat133/crouter/blob/fdcaf9120b9b4d0bb6c811d0ce75f935435e754d/providers/antigravity-claude.sh)；保留本地 Claude 4.6/GPT-OSS 映射；不能把官方 Claude 5.5 ID 硬塞进旧反代。 |
| `bedrock` | retained (local/native) | [来源](https://code.claude.com/docs/en/amazon-bedrock)；保留原生 SDK 的 opus/sonnet/haiku 别名与 AWS 认证链；不猜账户/区域 deployment。 |
| `bonsai` | retained (local/native) | [来源](https://github.com/Luckycat133/crouter/blob/fdcaf9120b9b4d0bb6c811d0ce75f935435e754d/providers/bonsai.sh)；保留固定 Bonsai 适配器及静态目录；上游模型路径仍是机器特定配置，不能声称可移植。 |
| `codex` | retained (local/native) | [来源](https://github.com/Luckycat133/crouter/blob/fdcaf9120b9b4d0bb6c811d0ce75f935435e754d/providers/codex.sh)；保留本地反代的 gpt-5.6-sol/terra/luna 映射；目录来自该反代 /v1/models，不拿官方 API 型号冒充反代支持。 |
| `dashscope` | updated | [来源](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview)；Upgrade explicit Token Plan flagship/Opus default to qwen4-max (keeping explicit model instead of auto); add qwen4-max, glm-5.4, and auto to PLAN_MODELS, and qwen3.7-plus to API_MODELS. |
| `dashscope-coding` | updated | [来源](https://help.aliyun.com/zh/model-studio/coding-plan)；Keep qwen3.7-plus default; expose all 6 documented exact Coding Plan models (qwen3.7-plus, qwen3.6-plus, qwen3.5-plus, kimi-k2.5, glm-5, MiniMax-M2.5). |
| `deepseek` | updated | [来源](https://api-docs.deepseek.com/quick_start/pricing/)；Retain deepseek-flash[1m] default, 1M context, 786432 compaction, and max effort; prune retired legacy aliases deepseek-v4-flash and deepseek-v4-flash-vision-exp from static seeds. |
| `fireworks` | updated | [来源](https://docs.fireworks.ai/nexus/harnesses/claude-code)；Keep glm-5p3-flash default (vision+coding); add verified serverless IDs glm-5p3, kimi-k3p1-pro, deepseek-v4p1-flash-1017 and ENABLE_TOOL_SEARCH=true. |
| `foundry` | retained (local/native) | [来源](https://code.claude.com/docs/en/microsoft-foundry)；保留原生 SDK 别名和 Azure 认证链，部署名由用户实际资源决定。 |
| `gemini-web` | retained (local/native) | `providers/gemini-web.sh`；Retain local Gemini Web gateway canonical Gemini 4 tier models (default gemini-4-neon). |
| `huawei` | updated | [来源](https://support.huaweicloud.com/usermanual-maas-modelarts/maas-modelarts-0121.html)；Align Token Plan models to the two currently documented IDs: glm-5.3 and deepseek-v4.1-flash-1017 (retiring unlisted glm-5.1 and deepseek-v4-flash). |
| `infini` | updated | [来源](https://docs.infini-ai.com/shared/gen-studio/coding-tools/gs-use-claude-code.html)；Keep glm-5.1 default and remote /v1/models discovery; add documented kimi-k2.7-code seed. |
| `llama-cpp` | retained (local/native) | `providers/llama-cpp.sh`；Retain local llama.cpp GGUF runtime profile and model identity. |
| `longcat` | updated | [来源](https://longcat.chat/platform/docs/zh/claude-code.html)；Retain LongCat-2.5 (latest release 2026-11-02); add documented MAX_OUTPUT_TOKENS=262144 from official Claude Code guide. |
| `meta` | updated | [来源](https://dev.meta.ai/docs/models)；Add newly launched muse-ember-1.1 as Haiku/Subagent tier per Meta coding-agents guide; retain muse-spark-1.3 default and muse-wonder-1.0 Opus. |
| `minimax` | updated | [来源](https://platform.minimax.cn/docs/m-plan/claude-code)；Upgrade default to MiniMax-M4[1m] across M Plan and API; retain MiniMax-M3.1-Flash as alternate, 1M context, 524288 compaction, and max effort. |
| `mlx-vlm` | retained (local/native) | `providers/mlx-vlm.sh`；Retain local MLX-VLM runtime profile and model identity. |
| `moonshot` | updated | [来源](https://www.kimi.com/code/docs/en/kimi-code/models.html)；Remove k3 and k3-256k (retiring 2026-12-18) from recommended PLAN_MODELS/MODEL_ALIASES; add k3.1-pro[1m] for Pro+/Allegretto+ while retaining 256K default budget and k3[1m] context override. |
| `nagaai` | updated | [来源](https://api.naga.ac/v1/models)；Upgrade to canonical anthropic/-prefixed dot IDs verified in live /v1/models and 2026-12-09 Claude Code guide: anthropic/claude-sonnet-5.5, anthropic/claude-opus-5.5, anthropic/claude-haiku-5.5, anthropic/claude-fable-5.2. |
| `ollama` | retained (local/native) | [来源](https://github.com/Luckycat133/crouter/blob/fdcaf9120b9b4d0bb6c811d0ce75f935435e754d/providers/ollama.sh)；保留已安装的 DFlash/MLX 路径；从本机 Ollama /v1/models 读取目录，不下载或替换模型。 |
| `openrouter` | updated | [来源](https://openrouter.ai/api/v1/models)；Verify nvidia/nemotron-3.5-super-vl:free remains active and free (1M/131072); add verified free agentic models meta/muse-ember-1.1:free and nvidia/nemotron-3.5-lightning:free to aliases and context overrides. |
| `ppio` | updated | [来源](https://ppio.com/docs/third-party/claude-code)；Upgrade flagship default to minimax/minimax-m4 and Haiku/Subagent to deepseek/deepseek-v4.1-flash; add verified 2026 models moonshotai/kimi-k3.1-pro, zai-org/glm-5.4, zai-org/glm-5.3, zai-org/glm-5.3-flash. |
| `qianfan` | updated | [来源](https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6)；Move personal Token Plan default from deprecating deepseek-v4-pro to glm-5.3 (available on all personal plans); add ernie-5.5-flash-preview, ernie-light-dt-1.0, qianfan-code-latest. |
| `qianfan-coding` | unchanged (date refreshed) | [来源](https://cloud.baidu.com/doc/qianfan/s/imlg0beiu)；No change: legacy Coding Plan stopped receiving model updates; keep qianfan-code-latest, deepseek-v4-pro, glm-5.1. |
| `qianfan-team` | updated | [来源](https://cloud.baidu.com/doc/qianfan/s/ymq8wwch2)；Align team Token Plan seeds to current documented table: deepseek-v4.1-flash-1017 (default), ernie-5.5-flash-preview, ernie-light-dt-1.0, glm-5.3, glm-5.3-flash, deepseek-v4-pro-0813. |
| `qiniu` | unchanged (date refreshed) | [来源](https://developer.qiniu.com/aitokenapi/13330/subscription-introduction)；No change: section 2.7 covered model list matches current provider declaration verbatim. |
| `requesty` | updated | [来源](https://router.requesty.ai/v1/models)；Upgrade anthropic/claude-fable-5.1 to verified anthropic/claude-fable-5.2; retain mixed dot/dash spellings verified in live catalog. |
| `siliconflow` | unchanged (date refreshed) | [来源](https://docs.siliconflow.cn/cn/userguide/guides/claude-code)；No change: official Claude Code doc lags behind repo; keep existing Pro seeds and remote /v1/models catalog discovery. |
| `songe` | retained (local/native) | `providers/songe.sh`；Retain local Songe learning proxy profile and live /v1/models discovery. |
| `splash` | retained (local/native) | `providers/splash.sh`；Retain local Splash native Messages multi-port profiles (including qwen4-35b-a3b). |
| `stepfun` | updated | [来源](https://platform.stepfun.com/docs/zh/guides/developer/integrations/claude-code)；Upgrade default from step-5-preview to GA step-5 (5-level effort support); add Step Plan-only step-router-v1 to PLAN_MODELS while keeping pay-as-you-go API_MODELS separate. |
| `tencent` | updated | [来源](https://cloud.tencent.com/document/product/1823/130060)；Remove 3 retired models (hy4-preview, deepseek-v4-flash-202605, deepseek-v4-pro-202606); add 6 new Token Plan models (glm-5.4, minimax-m4, minimax-m3.1-flash, kimi-k3.1-pro, step-5, hy4-flash); keep tc-code-latest default and hy3 API default. |
| `tencent-coding` | unchanged (date refreshed) | [来源](https://cloud.tencent.com/document/product/1823/130092)；No change: legacy Coding Plan still lists only tc-code-latest. |
| `vercel` | updated | [来源](https://ai-gateway.vercel.sh/v1/models)；Upgrade anthropic/claude-fable-5.1 to verified dot-separated anthropic/claude-fable-5.2 from live public catalog. |
| `vertex` | retained (local/native) | [来源](https://code.claude.com/docs/en/google-vertex-ai)；保留原生 SDK 别名、项目/区域与 ADC；不把公开 Anthropic ID 当作所有项目可用部署。 |
| `volcengine` | added (2026-12-13) | [来源](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-claude-code)；Add Volcengine Ark Agent Plan (`/api/plan`) + pay-as-you-go API (`/api/compatible`) with session-scoped `@volcengine/ark-cli@1.0.88` plugin. |
| `volcengine-coding` | added (2026-12-13) | [来源](https://ark.volcengine.com/region:cn-beijing/docs/coding-plan-personal-ai-claude-code)；Add Volcengine Ark Coding Plan (`/api/coding`) with session-scoped `@volcengine/ark-cli@1.0.88` plugin. |
| `xiaomi` | updated | [来源](https://mimo.mi.com/docs/zh-CN/quick-start/summary/model)；Add mimo-v2.6-pro-ultraspeed (now included on Token Plan Pro/Max, doc 2026-11-18) to PLAN_MODELS; keep mimo-v2.6-pro[1m] default. |
| `z-ai` | updated | [来源](https://docs.z.ai/devpack/tool/claude)；Upgrade default/Opus/Sonnet to glm-5.4[1m], retain Haiku/Subagent glm-5.3-flash[1m], update EFFORT to max, and retire legacy glm-5.2/5.1/5/4.7 seeds not listed in current Coding Plan overview. |

## 未验证边界

- `302ai` 的 `/v1/models` 需要认证（返回 HTTP 401），未做认证目录枚举。
- 全部远端变更均为文档与公开目录级核验（`primary-docs` / `live-public-catalog`），未执行真实 Key 端到端付费推理。
- `minimax` 客户端侧保留 `MiniMax-M4[1m]` 逻辑标识以启用 Claude Code 1M 窗口，上游 `PLAN_MODEL*`/`API_MODEL*` 映射为裸模型 ID `MiniMax-M4`（与 `deepseek`/`xiaomi` 保持一致）。
- `z-ai` 旧版 `glm-5.2`/`glm-5.1`/`glm-5`/`glm-4.7` 已从当前 Coding Plan 概览移除，故从静态推荐列表清理；若用户手动指定历史 ID，其上游透传行为未经实测。
- `moonshot` 的 `k3` 与 `k3-256k` 将于 2026-12-18 20:00 (UTC+8) 退役，已提前从推荐列表移除，同时保留 `k3[1m]` 上下文覆写以防过渡期回归。

## 社区实测与共创（Community Verification & Co-creation）

由于维护者并未同时持有全部商业订阅与 Token Plan，本次更新严格止步于厂商一手文档与公开目录核验。欢迎已购买对应套餐或 API 额度的社区用户协助实测并共建：

- **重点待实测套餐**：`z-ai`（Coding Plan `glm-5.4[1m]`、`EFFORT=max` 及 4 项官方 MCP）、`minimax`（M Plan `MiniMax-M4[1m]` -> 上游 `MiniMax-M4` 与 `minimax-coding-plan-mcp`）、`dashscope` / `dashscope-coding`（`qwen4-max`、`glm-5.4`、Plan 技能与 WebSearch MCP）、`tencent`（新增 6 款 Token Plan 模型）、`stepfun`（`step-5` GA 与 `step-router-v1`）、`moonshot`（`k3.1-pro[1m]`）、`qianfan` / `qianfan-team`（`glm-5.3`、`ernie-5.5-flash-preview`）、`huawei`、`xiaomi`（`mimo-v2.6-pro-ultraspeed`）、`longcat`（`MAX_OUTPUT_TOKENS=262144`）、`ppio`、`fireworks`、`302ai`、`requesty`、`vercel`、`nagaai`、`meta`。
- **最小安全实测步骤**（提交反馈前请务必脱敏，切勿粘贴 API Key、Token 或账号 ID）：
  1. 执行 `crouter doctor <provider>` 与 `crouter models <provider>`，确认路由面与模型目录正常。
  2. 启动 `crouter <provider>` 验证一轮普通对话、一次工具调用，以及（若适用）托管 MCP 工具或 `/model` 切换。
  3. 提交 Issue 或 PR，注明 provider 名称、计费面（`plan` / `api`）、模型 ID、实测日期，以及遇到的具体 HTTP 状态码与脱敏后的错误体。
