#!/bin/sh
# Pure fixture log ingestion/recorder and loopback native metadata lifecycle.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"${NODE_BIN:-node}" --test "$ROOT_DIR/test/omlx-metadata.test.js"
PYTHONDONTWRITEBYTECODE=1 "${OMLX_PYTHON:-python3}" "$ROOT_DIR/test/omlx-telemetry.py"
