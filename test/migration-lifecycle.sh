#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_SHELL=${TEST_SHELL:-sh} node --test "$ROOT_DIR/test/migration-lifecycle.test.js"
