---
name: qianfan-cli
description: Use Baidu Qianfan official CLI (@baiducloud/qianfan-cli) for model discovery, embeddings, image/video generation, usage stats, and diagnostics.
allowed-tools: Bash
---

# Baidu Qianfan CLI

Use the official `@baiducloud/qianfan-cli` package for Qianfan platform tasks
(`models list`, `+embedding`, `+gen`, `+video`, `service usage`, `doctor`).

Run without a global install:

```bash
npx -y @baiducloud/qianfan-cli@1.0.1 <command> --format json
```

Qianfan CLI uses local OAuth credentials managed by the user (`qianfan auth status --format json`).
If `configured` is `false`, ask the user to run `qianfan auth login` in their
own terminal. Never run `qianfan +connect` inside a crouter session (it mutates
global agent skill directories), and never print credentials.
