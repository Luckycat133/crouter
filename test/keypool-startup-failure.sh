#!/bin/sh
# A crashed proxy must not abort a legacy dual-source launch under errexit.
# Mandatory surface and legacy pools must still report failure.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LIB_DIR=$ROOT_DIR/lib
NODE_BIN=$(command -v node)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
BIN_DIR=$work/bin
TMPDIR=$work/tmp
export TMPDIR
mkdir "$BIN_DIR" "$TMPDIR"
printf 'process.exit(1);\n' > "$BIN_DIR/keypool-proxy"

. "$LIB_DIR/auth.sh"
die() { printf '%s\n' "$*" >&2; exit 1; }
info() { printf '%s\n' "$*" >> "$work/info"; }
PROVIDER_NAME=fixture
BASE_URL=https://fixture.invalid
_DUAL_COUNT=2
_DUAL_DEF_TOKEN=fake-plan
_DUAL_API_TOKEN=fake-api
KEYPOOL_URL=
start_dual_failover
[ -z "$KEYPOOL_URL" ]
[ -z "$KEYPOOL_PID" ]
grep -q 'using default account only' "$work/info"

resolve_surface_tokens() { _SURFACE_COUNT=1; }
build_surface_candidates() { printf '[{}]'; }
if (start_surface_pool) 2>"$work/surface-error"; then exit 1; fi
grep -q 'surface keypool failed to start' "$work/surface-error"

AUTH_KEYS=fixture-key
kc_get() { printf 'fixture-value'; }
if (start_keypool) 2>"$work/legacy-error"; then exit 1; fi
grep -q 'keypool proxy failed to start' "$work/legacy-error"
[ -z "$(ls -A "$TMPDIR")" ]
printf 'ok    keypool startup failure retains per-mode fallback and cleans the port file\n'
