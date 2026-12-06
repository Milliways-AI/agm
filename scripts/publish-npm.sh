#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI_DIR="$ROOT/cli"

DRY_RUN=0
case "${1:-}" in
  "")
    ;;
  --dry-run)
    DRY_RUN=1
    ;;
  -h|--help)
    echo "Usage: $(basename "$0") [--dry-run]"
    echo "Publishes @milliways-ai/agm from cli/ to npmjs. Pass --dry-run to preview without publishing."
    exit 0
    ;;
  *)
    echo "ERROR: Unknown option: $1" >&2
    echo "Usage: $(basename "$0") [--dry-run]" >&2
    exit 2
    ;;
esac

if [ "$#" -gt 1 ]; then
  echo "ERROR: Unexpected extra arguments: ${*:2}" >&2
  exit 2
fi

echo "=== Checking npm login ==="
if ! npm whoami >/dev/null 2>&1; then
  echo "ERROR: Not logged into npmjs. Run 'npm login' or set NPM_TOKEN in ~/.npmrc first." >&2
  exit 1
fi
WHO="$(npm whoami)"
echo "Logged into npm as: $WHO"

echo "=== Previewing package contents (npm pack --dry-run) ==="
(cd "$CLI_DIR" && npm pack --dry-run)

if [ "$DRY_RUN" = "1" ]; then
  echo "Dry-run complete. Re-run without --dry-run to publish @milliways-ai/agm."
  exit 0
fi

echo "=== Publishing @milliways-ai/agm to npmjs ==="
(cd "$CLI_DIR" && npm publish --access public)
echo "Published $(node -p "require('$CLI_DIR/package.json').name + '@' + require('$CLI_DIR/package.json').version")!"
