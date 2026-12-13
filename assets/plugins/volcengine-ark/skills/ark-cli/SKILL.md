---
name: ark-cli
description: Use Volcengine Ark CLI (arkcli) for Seedream/Seedance image and video generation, multimodal understanding, model/plan inspection, usage stats, and Ark docs lookup.
allowed-tools: Bash
---

# Volcengine Ark CLI

Use the official `@volcengine/ark-cli` package for Volcengine Ark platform
workflows beyond standard Claude Code chat (image/video generation via `+gen`,
multimodal understanding via `+understand`, docs search via `docs`, plan/model
checks via `plans` / `models`, and diagnostics via `doctor`).

The current crouter session supplies `ARK_API_KEY` and `ARK_BASE_URL` for the
active billing surface (Agent Plan `/api/plan/v3`, Coding Plan `/api/coding/v3`,
or pay-as-you-go `/api/v3`). Never print, persist, or pass the key on the
command line. Never run `arkcli auth login`, `arkcli +connect`, or
`arkcli helper` inside a crouter session because those commands mutate global
`~/.claude/settings.json` and `~/.claude.json`.

Run without a global install:

```bash
npx -y @volcengine/ark-cli@1.0.88 <command>
```

Inspect command flags first with `npx -y @volcengine/ark-cli@1.0.88 <command> --help`.
Never run billing/purchase commands (`plans buy`, `plans renew`, `rotate-apikey`)
without explicit user confirmation.
