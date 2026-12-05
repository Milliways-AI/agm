// Shared low-level filesystem, process, and path helpers for the agm CLI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const stateDir = () => process.env.AGM_HOME || path.join(os.homedir(), ".agm");

export const claudeHome = () =>
  process.env.CLAUDE_CONFIG_DIR || process.env.AGM_CLAUDE_HOME || path.join(os.homedir(), ".claude");

export const codexHome = () =>
  process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export const safeName = (name) =>
  String(name || "").replace(/[^a-z0-9._-]/gi, "_").replace(/^\.+/, "_");

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function writeJsonAtomic(file, value, { mode = 0o600, dirMode = 0o700, indent = 0 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: dirMode });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const text = (indent ? JSON.stringify(value, null, indent) : JSON.stringify(value)) + "\n";
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}
