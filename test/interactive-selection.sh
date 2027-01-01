#!/bin/sh
# All terminal/child/dispatcher fixtures run without any real model service.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"${NODE_BIN:-node}" --test "$ROOT_DIR/test/interaction-terminal.test.js" "$ROOT_DIR/test/interactive-child.test.js"
PYTHONDONTWRITEBYTECODE=1 python3 "$ROOT_DIR/test/interactive-selection.py"
