#!/bin/sh
# Actual launcher and session-owned MCP lifecycle; only synthetic fixtures.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"${NODE_BIN:-node}" --test --test-concurrency=1 "$ROOT_DIR/test/session-launch-lifecycle.test.js"
