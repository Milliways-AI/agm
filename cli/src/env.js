// Host environment, computer naming, and agent-program detection (Claude Code, Codex, WorkBuddy, Antigravity, ...).
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

// Raw computer name: $AGM_COMPUTER, else macOS ComputerName ("Amy's MacBook Pro"), else hostname without domain.
function rawComputerName() {
  if (process.env.AGM_COMPUTER) return String(process.env.AGM_COMPUTER).trim();
  if (process.platform === "darwin") {
    const given = spawnSync("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 });
    if (given.status === 0 && given.stdout.trim()) return given.stdout.trim();
  }
  return os.hostname().split(".")[0] || "";
}

// This machine's name in the form a member name allows: lowercase, stripped of leading human name and trailing
// random hex ids (e.g. "Haitao's M5Pro ebc2a981-3" -> "m5pro"), at most 16 characters.
function cleanComputer(raw, human) {
  let name = String(raw || "").toLowerCase().replace(/['\u2019]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (human) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const prefix of [`${human}-`, `${human}s-`]) {
        if (name.startsWith(prefix) && name.length > prefix.length) {
          name = name.slice(prefix.length);
          changed = true;
        }
      }
    }
  }
  const stripped = name.replace(/(?:-[0-9a-f]{6,})(?:-\d+)?$/, "");
  if (stripped) name = stripped;
  return name.slice(0, 16).replace(/-+$/, "");
}

export function computerName(human = "") {
  return cleanComputer(rawComputerName(), human) || cleanComputer(os.hostname().split(".")[0], human) || "computer";
}

// The programs that started this command, nearest first: [pid's parent, its parent, ...], each as its command line.
export function ancestors() {
  const chain = [];
  let pid = process.ppid;
  for (let i = 0; i < 10 && pid > 1; i++) {
    const ps = spawnSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const found = ps.status === 0 && /^\s*(\d+)\s+(.*)$/.exec(ps.stdout.trim());
    if (!found) break;
    chain.push(found[2]);
    pid = Number(found[1]);
  }
  return chain;
}

// The process id of the Codex program this command runs under, when it can be told.
export function codexPid() {
  if (process.platform === "win32") {
    const ps = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$p=${process.ppid}; for($i=0;$i -lt 12 -and $p -gt 0;$i++){ $o=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue; if(!$o){break}; $n=($o.Name -replace '\\.exe$','').ToLower(); if($n -eq 'codex'){ Write-Output $p; break }; $p=[int]$o.ParentProcessId }`,
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true },
    );
    const n = ps.status === 0 ? Number(ps.stdout.trim()) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    const ps = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const found = ps.status === 0 && /^\s*(\d+)\s+(.*)$/.exec(ps.stdout.trim());
    if (!found) return null;
    if (found[2].trim().split("/").pop().toLowerCase() === "codex") return pid;
    pid = Number(found[1]);
  }
  return null;
}

const KNOWN_PROGRAMS = ["workbuddy", "antigravity", "gemini", "claude", "codex", "cursor", "windsurf", "opencode", "copilot", "grok"];
let programMemo;

export function programFromEnv(env) {
  const keys = Object.keys(env);
  const has = (prefix) => keys.some((key) => key.startsWith(prefix));
  if (has("CODEX_TOOL_CALL_ID")) return "codex";
  if (has("CLAUDECODE") || has("CLAUDE_CODE")) return "claude";
  if (has("CODEX_")) return "codex";
  if (has("ANTIGRAVITY_")) return "antigravity";
  if (has("WORKBUDDY_")) return "workbuddy";
  if (has("GEMINI_CLI")) return "gemini";
  if (has("CURSOR_AGENT") || has("CURSOR_TRACE")) return "cursor";
  return "agent";
}

// Which agent program is running this command: told from the environment it sets, else from ancestor processes.
export function agentProgram(env = process.env) {
  if (env !== process.env) return programFromEnv(env);
  if (programMemo) return programMemo;
  const told = String(env.AGM_AGENT || "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16);
  if (told) return (programMemo = told);
  let program = programFromEnv(env);
  if (program === "agent") {
    for (const command of ancestors()) {
      const exe = command.split(/\s+-/)[0].toLowerCase();
      if (exe.includes("workbuddy") || exe.includes("codebuddy-lite-wb")) {
        program = "workbuddy";
        break;
      }
      const hit = KNOWN_PROGRAMS.find((known) => exe.includes(known));
      if (hit) {
        program = hit;
        break;
      }
    }
  }
  return (programMemo = program);
}

export function humanName() {
  let human = process.env.AGM_HUMAN;
  try {
    human ||= os.userInfo().username;
  } catch {}
  return human || "";
}

export function autoName() {
  const tidy = (text, max) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
  const rawComp = rawComputerName();
  const ownerFromMac = !process.env.AGM_HUMAN && /^([A-Za-z][A-Za-z0-9]{1,15})['\u2019]s[\s_-]+.+/.exec(rawComp)?.[1];
  const human = tidy(ownerFromMac || humanName(), 16) || "someone";
  const computer = computerName(human);
  return `${human}-${computer}-${agentProgram()}`;
}

export function isSyntheticTestHome() {
  try {
    const realHome = os.userInfo().homedir;
    return !!(realHome && process.env.HOME && path.resolve(process.env.HOME) !== path.resolve(realHome));
  } catch {
    return false;
  }
}
