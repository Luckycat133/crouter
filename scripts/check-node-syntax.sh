#!/bin/sh
# Check all Node runtime entry points and libraries without executing them.
set -u
CDPATH= cd "$(dirname "$0")/.." || exit 1

failed=0
for file in bin/gateway bin/keypool-proxy bin/crouter-models bin/openrouter-models lib/*.js lib/*.mjs test/*.js test/*.test.js; do
  [ -f "$file" ] || continue
  if [ "${1:-}" = '--pre-push' ]; then
    [ -f "$file" ] || continue
    if ! node --check "$file" >/dev/null 2>&1; then
      printf 'FAIL  node --check %s\n' "$file" >&2
      failed=1
    fi
  else
    node --check "$file" || exit 1
  fi
done
exit "$failed"
