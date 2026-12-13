---
name: bailian-cli
description: Use Alibaba Model Studio official bailian-cli (bl) for multimodal generation, embeddings, rerank, ParseX media understanding, RAG, and quota inspection.
allowed-tools: Bash
---

# Alibaba Model Studio CLI (`bailian-cli`)

Use the official `bailian-cli` package (`bl`) for Model Studio / DashScope
tasks such as image/video/speech generation, embeddings (`embedding create`),
rerank, document/media parsing, and quota checks.

The current crouter session supplies `DASHSCOPE_API_KEY` from the active
surface. Never print, persist, or pass `--api-key` on the command line. Never
run `bl auth login`, `bl mcp connect`, or `bl skill init` inside a crouter
session because those mutate global agent configuration.

Run without a global install:

```bash
npx -y bailian-cli@2.22.0 <command>
```

Note: Token Plan keys (`sk-sp-...`) support model calls (`bl search web` in
default model mode) but do not authorize Bailian WebSearch MCP (`--mode mcp`).
Inspect exact flags with `npx -y bailian-cli@2.22.0 <command> --help`.
