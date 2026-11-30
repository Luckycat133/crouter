#!/bin/sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PROVIDERS_DIR=$ROOT_DIR/providers
. "$ROOT_DIR/lib/provider.sh"
CROUTER_DISABLED_PROVIDERS='ollama songe'
provider_disabled ollama
! provider_disabled ollam
! provider_disabled splash
names=$(provider_names)
! printf '%s\n' "$names" | grep -qx ollama
! printf '%s\n' "$names" | grep -qx songe
printf '%s\n' "$names" | grep -qx splash
CROUTER_DISABLED_PROVIDERS=
provider_names | grep -qx ollama
printf '%s\n' 'provider disabling: exact names, listing and reversible configuration passed'
