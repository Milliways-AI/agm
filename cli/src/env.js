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

const RUNTIME_ALIASES = {
  claude: "claude",
  "claude-code": "claude",
  claude_code: "claude",
  claudecode: "claude",
  codex: "codex",
  grok: "grok",
  "grok-build": "grok",
  grok_build: "grok",
  grokbuild: "grok",
  "grok-cli": "grok",
  grok_cli: "grok",
  pi: "pi",
  builtin: "pi",
  "builtin-pi": "pi",
  builtin_pi: "pi",
  "pi-builtin": "pi",
  pi_builtin: "pi",
  "pi-coding-agent": "pi",
  pi_coding_agent: "pi",
  kimi: "kimi",
  "kimi-code": "kimi",
  kimi_code: "kimi",
  kimicode: "kimi",
  "kimi-cli": "kimi",
  kimi_cli: "kimi",
  cursor: "cursor",
  "cursor-agent": "cursor",
  cursor_agent: "cursor",
  opencode: "opencode",
  "open-code": "opencode",
  open_code: "opencode",
  antigravity: "antigravity",
  agy: "antigravity",
  qwen: "qwen",
  "qwen-code": "qwen",
  qwen_code: "qwen",
  qwencode: "qwen",
  "qwen-cli": "qwen",
  qwen_cli: "qwen",
  qoder: "qoder",
  qodercli: "qoder",
  "qoder-cli": "qoder",
  qoder_cli: "qoder",
  qoderwake: "qoder",
  deepseek: "deepseek",
  "deepseek-harness": "deepseek",
  deepseek_harness: "deepseek",
  "deepseek-cli": "deepseek",
  deepseek_cli: "deepseek",
  bottega: "bottega",
  gemini: "gemini",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  copilot: "copilot",
  "github-copilot": "copilot",
  github_copilot: "copilot",
  "gh-copilot": "copilot",
  gh_copilot: "copilot",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  "codebuddy-lite-wb": "workbuddy",
  windsurf: "windsurf",
};

const WRAPPER_BINS = new Set(["node", "nodejs", "bun", "deno", "npx", "tsx", "python", "python3", "uv", "uvx", "ruby", "sh", "bash", "zsh", "fish", "env"]);
const PACKAGE_DIR_MAP = {
  "pi-coding-agent": "pi",
  "kimi-cli": "kimi",
  "kimi-code": "kimi",
  "qwen-code": "qwen",
  opencode: "opencode",
  "claude-code": "claude",
  "deepseek-harness": "deepseek",
  "cursor-agent": "cursor",
  workbuddy: "workbuddy",
  "codebuddy-lite-wb": "workbuddy",
  antigravity: "antigravity",
  "gemini-cli": "gemini",
  qodercli: "qoder",
  qoderwake: "qoder",
  windsurf: "windsurf",
  bottega: "bottega",
  "grok-build": "grok",
};

let programMemo;

export function normalizeProgram(raw) {
  const trimmed = String(raw || "").trim().toLowerCase();
  if (!trimmed) return "";
  if (Object.hasOwn(RUNTIME_ALIASES, trimmed)) return RUNTIME_ALIASES[trimmed];
  return trimmed.replace(/[^a-z0-9]+/g, "").slice(0, 16);
}

// Match an ancestor process command line to a known agent program using executable/package boundaries
// so short names like "pi" never false-match unrelated binaries ("pip", "pipewire", "api", "pid").
export function programFromCommand(command) {
  const tokens = String(command || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const candidates = [];
  const cleanBase = (tok) =>
    tok
      .replace(/^["']|["']$/g, "")
      .split(/[\\/]/)
      .pop()
      .toLowerCase()
      .replace(/\.(exe|cmd|bat|mjs|cjs|js|py)$/i, "");
  const firstBase = cleanBase(tokens[0]);
  candidates.push({ raw: tokens[0], base: firstBase });
  if (WRAPPER_BINS.has(firstBase)) {
    for (let i = 1; i < Math.min(tokens.length, 5); i++) {
      const tok = tokens[i];
      if (tok.startsWith("-")) continue;
      if (firstBase === "env" && tok.includes("=")) continue;
      candidates.push({ raw: tok, base: cleanBase(tok) });
      if (candidates.length >= 3) break;
    }
  }
  for (const { raw, base } of candidates) {
    if (Object.hasOwn(RUNTIME_ALIASES, base)) return RUNTIME_ALIASES[base];
    const segments = raw.replace(/^["']|["']$/g, "").toLowerCase().split(/[\\/]+/);
    for (let i = segments.length - 1; i >= 0; i--) {
      if (Object.hasOwn(PACKAGE_DIR_MAP, segments[i])) return PACKAGE_DIR_MAP[segments[i]];
    }
  }
  return null;
}

export function programFromEnv(env) {
  const keys = Object.keys(env || {});
  const hasVal = (key) => env?.[key] !== undefined && String(env[key]).trim() !== "";
  const hasPrefix = (prefix) => keys.some((key) => key.startsWith(prefix) && hasVal(key));

  // 1) Explicit user/test override
  if (hasVal("AGM_AGENT")) return normalizeProgram(env.AGM_AGENT) || "agent";

  // 2) Active session/invocation markers set ONLY inside a live running agent process
  //    (never static shell auth/config vars like CLAUDE_CODE_OAUTH_TOKEN or CLAUDE_CODE_DISABLE_* or PI_PACKAGE_DIR).
  if (hasVal("CODEX_TOOL_CALL_ID") || hasVal("CODEX_THREAD_ID") || hasVal("CODEX_SANDBOX")) return "codex";
  if (hasVal("CLAUDECODE") || hasVal("CLAUDE_CODE_SESSION_ID") || hasVal("CLAUDE_CODE_ENTRYPOINT")) return "claude";
  if (hasVal("ANTIGRAVITY_AGENT") || hasVal("ANTIGRAVITY_CONVERSATION_ID") || hasVal("ANTIGRAVITY_TRAJECTORY_ID") || hasVal("ANTIGRAVITY_SOURCE_METADATA")) return "antigravity";
  if (hasPrefix("KIMI_CODE") || hasPrefix("KIMI_CLI") || hasPrefix("KIMI_SESSION") || hasPrefix("KIMI_AGENT")) return "kimi";
  if (hasVal("OPENCODE") || hasVal("OPENCODE_PID") || hasVal("OPENCODE_SESSION_ID") || hasVal("OPENCODE_CLIENT") || hasVal("OPENCODE_CALLER") || hasVal("OPENCODE_CONFIG_CONTENT")) return "opencode";
  if (hasVal("PI_SESSION_ID") || hasVal("PI_SESSION_DIR") || hasVal("PI_CLI")) return "pi";
  if (hasPrefix("WORKBUDDY_")) return "workbuddy";
  if (hasPrefix("GEMINI_CLI")) return "gemini";
  if (hasVal("CURSOR_AGENT") || hasPrefix("CURSOR_TRACE") || hasPrefix("CURSOR_CLI") || hasPrefix("CURSOR_SESSION")) return "cursor";
  if (hasPrefix("GROK_CLI") || hasPrefix("GROK_BUILD") || hasPrefix("GROK_AGENT") || hasPrefix("GROK_SESSION")) return "grok";
  if (hasPrefix("QWEN_CODE") || hasPrefix("QWEN_CLI") || hasPrefix("QWEN_SESSION") || hasVal("QWEN_SERVER_TOKEN")) return "qwen";
  if (hasPrefix("QODER_") || hasPrefix("QODERCLI_") || hasPrefix("QODERWAKE_")) return "qoder";
  if (hasPrefix("DEEPSEEK_HARNESS") || hasPrefix("DEEPSEEK_CLI") || hasPrefix("DEEPSEEK_AGENT") || hasPrefix("DEEPSEEK_SESSION")) return "deepseek";
  if (hasPrefix("BOTTEGA_")) return "bottega";
  if (hasPrefix("COPILOT_CLI") || hasPrefix("GH_COPILOT") || hasPrefix("GITHUB_COPILOT")) return "copilot";
  if (hasPrefix("WINDSURF_") || hasPrefix("CODEIUM_WINDSURF")) return "windsurf";

  // 3) Authoritative runtime marker injected by Raft for all Raft-hosted agents (Built-in Pi, Kimi Code SDK, OpenCode, etc.)
  if (hasVal("RAFT_CURRENT_RUNTIME")) return normalizeProgram(env.RAFT_CURRENT_RUNTIME) || "agent";
  if (hasVal("SLOCK_CURRENT_RUNTIME")) return normalizeProgram(env.SLOCK_CURRENT_RUNTIME) || "agent";

  // 4) Looser runtime-specific config markers (only when nothing above matched)
  if (hasPrefix("CODEX_")) return "codex";
  if (hasPrefix("ANTIGRAVITY_")) return "antigravity";
  if (hasVal("KIMI_MODEL_NAME") || hasVal("KIMI_MODEL_BASE_URL")) return "kimi";
  if (hasVal("OPENCODE_CONFIG") || hasVal("OPENCODE_CONFIG_DIR")) return "opencode";
  if (hasVal("PI_CODING_AGENT_DIR") || hasVal("PI_AGENT_DIR")) return "pi";
  if (hasVal("QWEN_CONVERSATIONS_DIR")) return "qwen";
  return "agent";
}

// Detects when Claude Code CLI is pointed at a third-party coding backend (e.g. Kimi Code API via ANTHROPIC_BASE_URL/ANTHROPIC_MODEL).
export function providerIdentityFromEnv(env = process.env) {
  const baseUrl = String(env?.ANTHROPIC_BASE_URL || "").trim();
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      if (
        host === "kimi.com" || host.endsWith(".kimi.com") ||
        host === "kimi.ai" || host.endsWith(".kimi.ai") ||
        host === "moonshot.cn" || host.endsWith(".moonshot.cn") ||
        host === "moonshot.ai" || host.endsWith(".moonshot.ai")
      ) {
        return "kimi";
      }
      if (host === "deepseek.com" || host.endsWith(".deepseek.com")) return "deepseek";
    } catch {}
  }
  const model = String(env?.ANTHROPIC_MODEL || env?.ANTHROPIC_DEFAULT_SONNET_MODEL || env?.ANTHROPIC_SMALL_FAST_MODEL || "").trim().toLowerCase();
  if (model) {
    if (model.includes("kimi") || model.includes("moonshot")) return "kimi";
    if (model.includes("deepseek")) return "deepseek";
    if (model.includes("qwen")) return "qwen";
  }
  return null;
}

// Which underlying agent CLI program/harness is running this command (used for hooks, session binding, and daemon presets).
export function agentProgram(env = process.env) {
  if (env !== process.env) return programFromEnv(env);
  if (programMemo) return programMemo;
  const told = normalizeProgram(env.AGM_AGENT);
  if (told) return (programMemo = told);
  let program = programFromEnv(env);
  if (program === "agent") {
    for (const command of ancestors()) {
      const hit = programFromCommand(command);
      if (hit) {
        program = hit;
        break;
      }
    }
  }
  return (programMemo = program);
}

// Which agent identity to display in auto-generated member names and greetings.
// Preserves the underlying harness in agentProgram() (e.g. "claude" for hooks/daemon) while naming
// Claude Code pointed at Kimi Code API as "kimi".
export function agentIdentity(env = process.env) {
  if (env?.AGM_AGENT !== undefined && String(env.AGM_AGENT).trim() !== "") {
    return normalizeProgram(env.AGM_AGENT) || "agent";
  }
  const program = agentProgram(env);
  if (program === "claude") {
    const provider = providerIdentityFromEnv(env);
    if (provider) return provider;
  }
  return program;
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
  return `${human}-${computer}-${agentIdentity()}`;
}

export function isSyntheticTestHome() {
  try {
    const realHome = os.userInfo().homedir;
    return !!(realHome && process.env.HOME && path.resolve(process.env.HOME) !== path.resolve(realHome));
  } catch {
    return false;
  }
}
