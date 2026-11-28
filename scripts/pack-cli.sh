#!/usr/bin/env bash
# Packs the agm CLI with the shared client core into one self-contained npm package.
# cli/core is a symlink to ../core (shared with the MCP server), and npm pack does not follow symlinks, so the
# package is built from a staging copy with the link resolved. Prints the path of the .tgz it made.
# Usage: scripts/pack-cli.sh [<output directory>]   (default: web-ui)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(cd "${1:-$root/web-ui}" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -RL "$root/cli" "$stage/agm"
rm -rf "$stage/agm/node_modules"
cd "$stage/agm"
packed="$(npm pack --silent)"
mv "$packed" "$out/agm.tgz"
echo "$out/agm.tgz"
