# Release checks

Use focused offline tests for the affected behavior. Before release, run every `test/*.sh` under both `sh` and `dash`; the legacy smoke test alone is insufficient. Run from an isolated checkout, propagate TEST_SHELL and retain failures. Syntax checks must visit each file, not pass later filenames as shell positional arguments.

```sh
failed=0
for shell in sh dash; do
  for test_file in test/*.sh; do
    TEST_SHELL="$shell" "$shell" "$test_file" || failed=1
  done
  for file in bin/crouter install.sh lib/*.sh providers/*.sh test/*.sh; do
    "$shell" -n "$file" || failed=1
  done
done
test "$failed" -eq 0 || exit 1
shellcheck --severity=warning --exclude=SC1007,SC1090,SC1091,SC2034,SC2120 \
  .githooks/pre-push bin/crouter completions/crouter.bash \
  config.example.sh install.sh lib/*.sh providers/*.sh test/*.sh || exit 1
for file in bin/gateway bin/keypool-proxy bin/crouter-models bin/openrouter-models lib/*.js lib/*.mjs; do
  node --check "$file" || exit 1
done
./bin/crouter --version || exit 1
git diff --check
```

`VERSION` is the only runtime version source. Keep the README badge and newest CHANGELOG release aligned; retain `Unreleased` for pending changes and order published releases newest first. Install with `./install.sh`; command usage belongs in [README.md](../README.md).
