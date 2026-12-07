// Claude Code hook configuration: workdir-scoped `.claude/settings.json` + native `asyncRewake` detection.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REL = path.join(".claude", "settings.json");
const MARK = "agm.js\" hook";

function isScopedWorkdir(workdir) {
  if (!workdir) return false;
  try {
    return path.resolve(workdir) !== path.resolve(os.homedir());
  } catch {
    return false;
  }
}

export function globalSettingsFile() {
  return process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, path.basename(REL))
    : path.join(os.homedir(), REL);
}

export function settingsFile({ workdir } = {}) {
  // Prefer workdir-local `<workdir>/.claude/settings.json` whenever a non-HOME workdir is given
  // (unless CLAUDE_CONFIG_DIR explicitly overrides it), so sibling agents on one OS user stay isolated.
  if (!process.env.CLAUDE_CONFIG_DIR && isScopedWorkdir(workdir)) {
    return path.join(path.resolve(workdir), REL);
  }
  return globalSettingsFile();
}

export function candidateFiles({ workdir } = {}) {
  return isScopedWorkdir(workdir)
    ? [settingsFile({ workdir })]
    : [...new Set([settingsFile({ workdir }), path.join(process.cwd(), REL)])];
}

function wakeSearchFiles(workdir) {
  return [
    ...(isScopedWorkdir(workdir)
      ? [path.join(path.resolve(workdir), ".claude", "settings.json"), path.join(path.resolve(workdir), ".claude", "settings.local.json")]
      : []),
    path.join(process.cwd(), ".claude", "settings.json"),
    path.join(process.cwd(), ".claude", "settings.local.json"),
    globalSettingsFile(),
  ];
}

export function hasClaudeWake(name, { workdir } = {}) {
  return wakeSearchFiles(workdir).some((file) => {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return (data.hooks?.Stop || []).some((group) =>
        (group.hooks || []).some((hook) =>
          hook.asyncRewake === true
          && typeof hook.command === "string"
          && hook.command.includes(MARK)
          && (hook.command.endsWith(` --as ${name} rewake`) || hook.command.endsWith(" --format claude rewake"))),
      );
    } catch {
      return false;
    }
  });
}

export function claudeSupportsRewake() {
  if (process.env.AGM_CLAUDE_VERSION) {
    const version = /^(\d+)\.(\d+)\.(\d+)/.exec(String(process.env.AGM_CLAUDE_VERSION).trim());
    return !!(version && (+version[1] > 2 || (+version[1] === 2 && (+version[2] > 1 || (+version[2] === 1 && +version[3] >= 296)))));
  }
  const bin = (process.env.AGM_CLAUDE_BIN || "claude").trim();
  if (!bin) return false;
  const opts = { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
  let res = spawnSync(bin, ["--version"], { ...opts, shell: false });
  if (process.platform === "win32" && res.error && (res.error.code === "ENOENT" || res.error.code === "EINVAL")) {
    const quoted = `"${bin.replace(/"/g, '""')}"`;
    res = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${quoted} --version"`], {
      ...opts,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  const raw = typeof res.stdout === "string" ? res.stdout : "";
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  return !!(version && (+version[1] > 2 || (+version[1] === 2 && (+version[2] > 1 || (+version[2] === 1 && +version[3] >= 296)))));
}

export const claudeHooks = {
  host: "claude",
  settingsFile,
  globalSettingsFile,
  candidateFiles,
  supportsRewake: claudeSupportsRewake,
};
