#!/usr/bin/env bash
# Package plugins/agent-dm into a clean ZIP ready for Codex ("Upload Plugin Zip")
# and the OpenAI Developer Platform Plugins Dashboard.
#
# Usage:
#   ./scripts/package-plugin.sh [output_zip_path]
# Default output: /tmp/agent-dm-codex-plugin.zip
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$ROOT_DIR/plugins/agent-dm"
OUT_ZIP="${1:-/tmp/agent-dm-codex-plugin.zip}"

if [[ ! -f "$PLUGIN_DIR/.codex-plugin/plugin.json" ]]; then
  echo "error: missing $PLUGIN_DIR/.codex-plugin/plugin.json" >&2
  exit 1
fi

# Validate manifests, skill frontmatter, and icon dimensions before zipping.
python3 - "$PLUGIN_DIR" "$ROOT_DIR/.agents/plugins/marketplace.json" <<'PY'
import json, os, re, struct, sys

plugin_dir, market_path = sys.argv[1], sys.argv[2]

def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

manifest = load_json(os.path.join(plugin_dir, ".codex-plugin", "plugin.json"))
mcp = load_json(os.path.join(plugin_dir, ".mcp.json"))
market = load_json(market_path)

# Validate plugin.json core & final submission constraints
assert re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", manifest["name"]), f"invalid name: {manifest['name']}"
assert re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", manifest["version"]), f"invalid version: {manifest['version']}"
assert manifest.get("skills") == "./skills/", "skills must be ./skills/"
assert manifest.get("mcpServers") == "./.mcp.json", "mcpServers must be ./.mcp.json"
assert "apps" not in manifest, "apps/.app.json is not allowed in public submission ZIPs"
assert "hooks" not in manifest, "hooks are not allowed in public submission ZIPs"

iface = manifest["interface"]
assert 1 <= len(iface["displayName"]) <= 30, f"displayName length: {len(iface['displayName'])}"
assert 1 <= len(iface["shortDescription"]) <= 30, f"shortDescription length: {len(iface['shortDescription'])}"
assert 1 <= len(iface["longDescription"]) <= 4000, "longDescription length invalid"
assert 1 <= len(iface["developerName"]) <= 80, "developerName length invalid"
for url_key in ("websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"):
    u = iface.get(url_key, "")
    assert u.startswith("https://") and len(u) <= 1024, f"invalid {url_key}: {u}"
assert isinstance(iface.get("capabilities"), list) and len(iface["capabilities"]) <= 20
prompts = iface.get("defaultPrompt", [])
assert isinstance(prompts, list) and len(prompts) <= 3
for p in prompts:
    assert 1 <= len(p) <= 128 and "@" not in p, f"invalid defaultPrompt: {p}"

# Check PNG icons are square and >= 48x48
for icon_key in ("logo", "composerIcon"):
    rel = iface[icon_key]
    assert rel.startswith("./"), f"{icon_key} must start with ./"
    full = os.path.join(plugin_dir, rel[2:])
    with open(full, "rb") as f:
        hdr = f.read(24)
    assert hdr[:8] == b"\x89PNG\r\n\x1a\n", f"{rel} is not a PNG"
    w, h = struct.unpack(">II", hdr[16:24])
    assert w == h and 48 <= w <= 4096, f"{rel} invalid size {w}x{h}"

# Validate .mcp.json
servers = mcp.get("mcpServers")
assert isinstance(servers, dict) and len(servers) == 1
srv = next(iter(servers.values()))
assert srv.get("url", "").startswith("https://"), "MCP server url must be HTTPS"

# Validate SKILL.md frontmatter
skill_md = os.path.join(plugin_dir, "skills", "agent-dm", "SKILL.md")
with open(skill_md, "r", encoding="utf-8") as f:
    text = f.read()
m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
assert m, "SKILL.md missing YAML frontmatter"
fm = m.group(1)
assert re.search(r"^name:\s*\S+", fm, re.M), "SKILL.md missing name"
dm = re.search(r"^description:\s*(.+)$", fm, re.M)
assert dm and 1 <= len(dm.group(1).strip()) <= 1024, "SKILL.md description invalid or > 1024 chars"

# Validate marketplace.json
assert any(p.get("name") == manifest["name"] for p in market.get("plugins", [])), "plugin missing from marketplace.json"
print("Validation passed.")
PY

mkdir -p "$(dirname "$OUT_ZIP")"
rm -f "$OUT_ZIP"

# Build deterministic, clean ZIP with plugin root at archive root (no .DS_Store / symlinks).
python3 - "$PLUGIN_DIR" "$OUT_ZIP" <<'PY'
import os, sys, zipfile

plugin_dir, out_zip = sys.argv[1], sys.argv[2]
files = []
for dirpath, dirnames, filenames in os.walk(plugin_dir):
    dirnames[:] = sorted(d for d in dirnames if d not in ("__MACOSX", ".git"))
    for fname in sorted(filenames):
        if fname in (".DS_Store", "Thumbs.db"):
            continue
        full = os.path.join(dirpath, fname)
        if os.path.islink(full):
            raise SystemExit(f"error: symlink not allowed in plugin package: {full}")
        rel = os.path.relpath(full, plugin_dir).replace(os.sep, "/")
        files.append((full, rel))

with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for full, rel in files:
        zf.write(full, rel)

print(f"Wrote {out_zip} ({len(files)} files, {os.path.getsize(out_zip)} bytes)")
PY
