#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_SHELL=${TEST_SHELL:-sh} "${NODE_BIN:-node}" --test "$ROOT_DIR/test/local-profile-consistency.test.js"
