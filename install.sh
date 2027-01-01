#!/bin/sh
# Install only crouter; never replace a command without verified ownership.
set -u
die() { printf 'crouter: %s\n' "$*" >&2; exit 1; }
case $0 in /*) SELF=$0 ;; *) SELF=$(pwd -P)/$0 ;; esac
_hops=0
_seen='
'
while [ -L "$SELF" ]; do
  _hops=$((_hops+1)); [ "$_hops" -le 40 ] || die 'installer executable symlink loop'
  _dir=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd -P) || die 'cannot locate installer'
  SELF=$_dir/${SELF##*/}
  case $_seen in *"
$SELF
"*) die 'installer executable symlink loop' ;; esac
  _seen="$_seen$SELF
"
  _link=$(readlink "$SELF"; _readlink_rc=$?; printf x; exit "$_readlink_rc") || die 'cannot read installer link'
  _link=${_link%x}
  _link=${_link%'
'}
  case $_link in ''|*'
'*) die 'invalid installer link' ;; esac
  case $_link in /*) SELF=$_link ;; *) SELF=$_dir/$_link ;; esac
done
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd -P) || die 'cannot locate checkout'
. "$ROOT_DIR/lib/path-identity.sh" || die 'missing path identity helper'
. "$ROOT_DIR/lib/config-load.sh" || die 'missing config loader'
. "$ROOT_DIR/lib/install-state.sh" || die 'missing install ownership helper'
VERSION=$(cat "$ROOT_DIR/VERSION" 2>/dev/null || echo unknown)
if [ -z "${INSTALL_DIR:-}" ]; then
  [ -n "${HOME:-}" ] || die 'INSTALL_DIR or HOME is required'
  INSTALL_DIR=$HOME/.local/bin
fi
crouter_install "$INSTALL_DIR" || exit $?
echo "crouter $VERSION"
case :$PATH: in
  *:"$INSTALL_DIR":*) ;;
  *) echo "NOTE: $INSTALL_DIR is not on your PATH." ;;
esac
echo "Try: crouter list"
echo "Optional: enable shell autocompletion - see README (completions/)."
