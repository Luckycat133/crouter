#!/bin/sh
# Direct real launcher/install/uninstall with private filesystem and process fixtures.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PYTHONDONTWRITEBYTECODE=1 python3 "$ROOT_DIR/test/entry-lifecycle.py"
