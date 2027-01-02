#!/bin/sh
# Only in-process synthetic logs, request rows and sampled values.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PYTHONDONTWRITEBYTECODE=1 "${OMLX_PYTHON:-python3}" "$root/test/omlx-metrics.py"
