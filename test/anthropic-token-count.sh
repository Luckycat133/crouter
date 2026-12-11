#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
HOME="$TMP_DIR" XDG_CONFIG_HOME="$TMP_DIR/config" \
  "${NODE_BIN:-node}" "$ROOT_DIR/test/anthropic-token-count.mjs"
