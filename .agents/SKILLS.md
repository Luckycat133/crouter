# Project skills

Use the matching project skill in `.agents/skills/` first. Add specialists only as needed. Follow the user and repository rules.

| Skill | Use here for |
|---|---|
| [crouter-development](skills/crouter-development/SKILL.md) | Claude Code-only product development: interactive UX, model switching, account/subscription/key automation, App reverse-proxy sources, staged implementation and acceptance. Load only its relevant references; reuse the focused Skills below. |
| [crouter-runtime-diagnostics](skills/crouter-runtime-diagnostics/SKILL.md) | Existing provider/client failures, redacted route evidence, streaming/tool and local-proxy diagnosis |
| `crouter-maintenance` | Provider contracts, auth isolation, lifecycle, gateway, portability, and releases |
| `crouter-provider-dev` | Universal provider development across all 5 archetypes, using the relevant contract stages (docs audit, parameters, session MCP assets, routing, and verification) |
| `crouter-provider-plan` | Provider subscription plans (Coding/Agent/Token Plan), dual-surface auth, session MCP assets, and matrix tests |
| `github-actions` | Shell-project CI workflow design and debugging |
| `cua-driver` (global) | Native desktop GUI automation via global skill when desktop interaction is needed |
| `github-release` | GitHub Releases, SemVer tagging, and Keep a Changelog release workflows |
| `distribution-publisher` (Claude Agent) | Dedicated agent (`~/.claude/agents/distribution-publisher.md`) for MCP/Skill registries, ClawHub, `skills.sh`, GEO/`llms.txt`, and launch copy |

Keep reusable local knowledge here. Link clients to the maintained source, never an archived copy. Start with focused checks.
