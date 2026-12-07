#!/bin/sh
# Shared local runtime helpers for child-process reaping and MLX realpath model verification.

# Stop and reap a session-spawned background PID without failing under `set -eu`.
stop_reap_pid() {
  [ -n "${1:-}" ] || return 0
  kill "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}

# Verify an MLX server's `/health` + `/v1/models` responses resolve to the exact
# expected model directory via `fs.realpathSync` and print the advertised model ID.
verify_mlx_native_model() {
  node -e '
    const fs = require("fs");
    try {
      const expected = fs.realpathSync(process.argv[1]);
      const health = JSON.parse(process.argv[2]);
      const models = JSON.parse(process.argv[3]);
      if (health.status !== "healthy" || health.model_ready === false ||
          fs.realpathSync(health.loaded_model) !== expected) process.exit(1);
      const match = models.data?.find(row => {
        try { return fs.realpathSync(row.id) === expected; } catch { return false; }
      });
      if (!match) process.exit(1);
      process.stdout.write(match.id);
    } catch { process.exit(1); }
  ' "$1" "$2" "$3"
}
