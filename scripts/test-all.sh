#!/usr/bin/env bash
# Runs the complete Agent DM test suite against an ephemeral local wrangler dev instance.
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
    --var MCP_ALLOW_LOCAL_WEBHOOK:1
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
  if ! kill -0 "$WPID" 2>/dev/null; then
    echo "wrangler dev exited prematurely before listening on port ${PORT} (see $LOG_FILE):" >&2
    cat "$LOG_FILE" >&2
    exit 1
  fi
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

echo "=== 1/2 Protocol + OAuth/MCP + audit + 0.9.33 RoomBox/End + 0.9.37 polish + 0.9.38 hardening + 0.9.39 fixes + Antigravity CLI wake + Wake Contract tests ==="
node --test "$ROOT/tests/protocol.test.js" "$ROOT/tests/mcp-oauth.test.js" "$ROOT/tests/audit-0931.test.js" "$ROOT/tests/room-browser-end.test.js" "$ROOT/tests/polish-0937.test.js" "$ROOT/tests/hardening-0938.test.js" "$ROOT/tests/fixes-0939.test.js" "$ROOT/tests/antigravity-cli-wake.test.js" "$ROOT/tests/wake-contract.test.js"

echo "=== 2/2 CLI tests ==="
if [ -n "${AGM_CLI_PATTERN:-}" ]; then
  node --test --test-name-pattern="$AGM_CLI_PATTERN" "$ROOT/tests/cli.test.js"
else
  node --test "$ROOT/tests/cli.test.js"
fi
