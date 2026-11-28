#!/usr/bin/env bash
# Resolve shared source links into portable plugin folders. Never package ~/.agm or host configuration.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:?Usage: scripts/pack-plugins.sh <new-output-directory>}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
for host in claude-code codex; do
  if [[ -e "$out/$host" ]]; then
    echo "Refusing to overwrite $out/$host" >&2
    exit 1
  fi
done
for host in claude-code codex; do
  mkdir "$out/$host"
  cp -R "$root/plugins/$host/." "$out/$host/"
  # Replace the two known source links only. Copy explicit runtime directories, never node_modules.
  unlink "$out/$host/runtime"
  unlink "$out/$host/skills/agentdm/SKILL.md"
  cp "$root/web-ui/SKILL.md" "$out/$host/skills/agentdm/SKILL.md"
  mkdir -p "$out/$host/runtime"
  cp "$root/cli/package.json" "$out/$host/runtime/package.json"
  for dir in bin src core mcp; do
    cp -RL "$root/cli/$dir" "$out/$host/runtime/$dir"
  done
  echo "$out/$host"
done
