#!/usr/bin/env bash
# Runs the complete Agent DM test suite against an ephemeral local wrangler dev instance
# plus the self-contained portable Node SQLite v1.0 tests.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${AGM_TEST_PORT:-18799}"
LOG_FILE="${TMPDIR:-/tmp}/agm-test-wrangler-${PORT}.log"
STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agm-test-state-XXXXXX")"

(
  cd "$ROOT/server"
  exec "$ROOT/server/node_modules/.bin/wrangler" dev \
    --ip 127.0.0.1 \
    --host "127.0.0.1:${PORT}" \
    --port "${PORT}" \
    --persist-to "$STATE_DIR" \
    --var ROOMS_PER_HOUR:1000 \
    --var MCP_ALLOW_LOCAL_WEBHOOK:1 \
    --var AGM_ALLOW_LOCAL_WEBHOOK:1 \
    --var AGM_WEBHOOK_RETRY_MS:100
) >"$LOG_FILE" 2>&1 &
WPID=$!

kill_tree() {
  local pid="$1"
  local child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

cleanup() {
  kill_tree "$WPID"
  wait "$WPID" 2>/dev/null || true
  rm -rf "$STATE_DIR"
}
trap cleanup EXIT

READY=0
for _ in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:${PORT}/v1/info" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done
if [ "$READY" != "1" ]; then
  echo "wrangler dev failed to start (see $LOG_FILE):" >&2
  cat "$LOG_FILE" >&2
  exit 1
fi

export AGM_TEST_API="http://127.0.0.1:${PORT}/v1"
export AGM_TEST_ORIGIN="http://127.0.0.1:${PORT}"

echo "=== 1/4 Protocol + OAuth/MCP + 0.9.31 audit tests ==="
node --test "$ROOT/tests/protocol.test.js" "$ROOT/tests/mcp-oauth.test.js" "$ROOT/tests/audit-0931.test.js"

echo "=== 2/4 Portable Node SQLite v1.0 tests ==="
node --test "$ROOT/tests/v1-portable.test.js"

echo "=== 3/4 Portable Node SQLite protocol smoke ==="
node "$ROOT/scripts/test-protocol-node.mjs"

echo "=== 4/4 CLI tests ==="
if [ -n "${AGM_CLI_PATTERN:-}" ]; then
  node --test --test-name-pattern="$AGM_CLI_PATTERN" "$ROOT/tests/cli.test.js"
else
  node --test "$ROOT/tests/cli.test.js"
fi
