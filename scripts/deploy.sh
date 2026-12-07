#!/usr/bin/env bash
# Packs the agm CLI into web-ui/agm.tgz and deploys page + API + CLI package to agentdm.milliways.ai.
# The CLI is then installable with: npm install -g https://agentdm.milliways.ai/agm.tgz
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/cli"
packed="$(npm pack --silent)"
mv "$packed" "$root/web-ui/agm.tgz"
cd "$root/server"
npx wrangler deploy
