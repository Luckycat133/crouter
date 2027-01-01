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
AUTH_REFERENCE='printf fixture-only'
CROUTER_ALLOW_AUTH_COMMAND=1
export CROUTER_ALLOW_AUTH_COMMAND
CROUTER_METADATA_PASSIVE=1
test "$(provider_status)" = unknown
CROUTER_METADATA_PASSIVE=0
test "$(provider_status)" = ready
printf '%s\n' 'passive inventory: credential commands skipped; explicit normal auth retained'

# Check the actual home inventory dispatcher, not just provider_status when
# a caller happened to set the passive flag manually.
repo="$fixture_dir/repo"
mkdir -p "$repo/bin" "$repo/lib" "$repo/providers" "$fixture_dir/home"
cp "$ROOT_DIR/bin/crouter" "$repo/bin/"
cp "$ROOT_DIR"/lib/*.sh "$ROOT_DIR"/lib/*.js "$repo/lib/"
printf 'fixture\n' > "$repo/VERSION"
cat > "$repo/providers/command-fixture.sh" <<'EOF'
PROVIDER_NAME=command-fixture
BASE_URL=http://127.0.0.1:9
MODEL=fixture
AUTH_MODE=command
AUTH_REFERENCE='"$AUTH_HELPER"'
MODELS_DISCOVERY=static
EOF
SPY="$fixture_dir/auth-called"
AUTH_HELPER="$fixture_dir/auth-helper"
cat > "$AUTH_HELPER" <<'EOF'
#!/bin/sh
printf invoked > "$SPY"
printf fixture-token
EOF
chmod 700 "$AUTH_HELPER"
export SPY AUTH_HELPER
HOME="$fixture_dir/home" XDG_STATE_HOME="$fixture_dir/home/state" XDG_CONFIG_HOME="$fixture_dir/home/config" \
  "${TEST_SHELL:-sh}" "$repo/bin/crouter" _inventory > "$fixture_dir/inventory.jsonl"
test ! -e "$SPY" || { printf '%s\n' 'FAIL home inventory executed a credential-producing command' >&2; exit 1; }
"${NODE_BIN:-node}" - "$fixture_dir/inventory.jsonl" <<'NODE'
const assert=require('node:assert/strict'),fs=require('node:fs');
const rows=fs.readFileSync(process.argv[2],'utf8').trim().split('\n').map(JSON.parse);
assert.equal(rows.length,1);assert.equal(rows[0].name,'command-fixture');assert.equal(rows[0].status,'unknown');
NODE
HOME="$fixture_dir/home" XDG_STATE_HOME="$fixture_dir/home/state" XDG_CONFIG_HOME="$fixture_dir/home/config" \
  "${TEST_SHELL:-sh}" "$repo/bin/crouter" list --all > "$fixture_dir/list"
test -e "$SPY"
printf '%s\n' 'passive inventory: real home never resolves command credentials; explicit list retained'
