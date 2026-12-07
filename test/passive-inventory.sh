#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fixture_dir=$(mktemp -d)
trap 'rm -rf "$fixture_dir"' EXIT HUP INT TERM
. "$ROOT_DIR/lib/auth.sh"
. "$ROOT_DIR/lib/commands.sh"
is_dual_source() { return 1; }
NATIVE_BACKEND=
AUTH_MODE='command'
AUTH_REFERENCE='touch "$fixture_dir/command-ran"; printf fixture-only'
CROUTER_METADATA_PASSIVE=1
test "$(provider_status)" = unknown
test ! -e "$fixture_dir/command-ran"
CROUTER_METADATA_PASSIVE=0
test "$(provider_status)" = ready
test -e "$fixture_dir/command-ran"
printf '%s\n' 'passive inventory: credential commands skipped; explicit normal auth retained'
