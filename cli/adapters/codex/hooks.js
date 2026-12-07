// Codex hook configuration: per-profile entries inside `~/.codex/hooks.json`.
import os from "node:os";
import path from "node:path";

const REL = path.join(".codex", "hooks.json");

export function globalSettingsFile() {
  return process.env.CODEX_HOME
    ? path.join(process.env.CODEX_HOME, path.basename(REL))
    : path.join(os.homedir(), REL);
}

export function settingsFile() {
  return globalSettingsFile();
}

export function candidateFiles() {
  return [settingsFile()];
}

export const codexHooks = {
  host: "codex",
  settingsFile,
  globalSettingsFile,
  candidateFiles,
  supportsRewake: () => false,
};
