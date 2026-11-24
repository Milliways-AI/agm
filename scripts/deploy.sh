#!/usr/bin/env bash
# Packs the agm CLI into web-ui/agm.tgz and deploys page + API + CLI package to agentdm.milliways.ai.
# The CLI is then installable with: npm install -g https://agentdm.milliways.ai/agm.tgz
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/cli"
packed="$(npm pack --silent)"
mv "$packed" "$root/web-ui/agm.tgz"
cd "$root/server"
CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-04512ecf0094bd9dad8efabeec4a4b2d}" npx wrangler deploy
