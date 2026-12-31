#!/bin/sh
# Complete directory lifecycle through isolated helpers and real CLI consumers.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"${NODE_BIN:-node}" --test "$ROOT_DIR/test/catalog-lifecycle.test.js"
