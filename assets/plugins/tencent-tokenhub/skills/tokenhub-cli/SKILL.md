---
name: tokenhub-cli
description: Use Tencent Cloud TokenHub official CLI (tencent-tokenhub-cli / thcli) for model discovery, image/video/3D generation, Token Plan usage inspection, and diagnostics.
allowed-tools: Bash
---

# Tencent Cloud TokenHub CLI (`thcli`)

Use the official `tencent-tokenhub-cli` package for TokenHub tasks (`models list`,
`+gen`, `plan personal`, `doctor`).

Run without a global install:

```bash
npx -y tencent-tokenhub-cli@1.0.3 <command>
```

`thcli` uses local OAuth credentials managed by the user (`thcli doctor`). If
not logged in, ask the user to run `thcli auth login` in their own terminal.
Never run `thcli +connect` or `thcli equip` inside a crouter session because
those commands overwrite global `~/.claude/settings.json` and skill directories.
Never execute billing or key-creation commands without explicit confirmation.
