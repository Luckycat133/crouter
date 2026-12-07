#!/bin/sh
# Real proxy child processes and loopback fixtures; no credentials or inference.
set -eu
ROOT_DIR=${ROOT_DIR:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}
TEST_SHELL=${TEST_SHELL:-sh}
export ROOT_DIR TEST_SHELL
for proxy in gateway keypool; do
  CROUTER_TEST_PROXY="$proxy" "${NODE_BIN:-node}" --test "$ROOT_DIR/test/proxy-cancellation.test.js"
done
