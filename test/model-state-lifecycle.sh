#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec "${NODE_BIN:-node}" "$ROOT_DIR/test/model-state-lifecycle.js" "$ROOT_DIR"
