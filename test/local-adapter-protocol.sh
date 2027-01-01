#!/bin/sh
# Local protocol fixtures use only synthetic data and ephemeral loopback peers.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"${NODE_BIN:-node}" --test "$ROOT_DIR/test/local-adapter-protocol.test.js"
