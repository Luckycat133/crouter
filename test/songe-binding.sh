#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PYTHONDONTWRITEBYTECODE=1 "${PYTHON_BIN:-python3}" "$ROOT_DIR/test/songe-binding.py"
