// Who is running agm: the human, the computer and the agent program, for the name an agent gets when it does not
// choose one (<human>-<computer>-<agent>, for example amy-macbook-claude).
import os from "node:os";
import { spawnSync } from "node:child_process";

// This machine's name in the form a member name allows: the hostname without its domain, lowercase, at most 16 characters.
export function computerName() {
  // On a Mac the name its owner gave it ("Amy's MacBook Pro") says more than the network hostname, which the
  // network may have changed or numbered.
  let raw = "";
  if (process.platform === "darwin") {
    const given = spawnSync("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 });
    if (given.status === 0) raw = given.stdout.trim();
  }
  const tidy = (text) => text.toLowerCase().replace(/['\u2019]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16).replace(/-+$/, "");
  const name = tidy(raw) || tidy(os.hostname().split(".")[0]);
  return name || "computer";
}

// The programs that started this command, nearest first: [pid's parent, its parent, ...], each as its command line.
// Empty where ps is missing (Windows) or forbidden.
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

const KNOWN_PROGRAMS = ["antigravity", "gemini", "claude", "codex", "cursor", "windsurf", "opencode", "copilot"];
let programMemo;

// Which agent program is running this command: told from the environment it sets, else from the program that
// started this command. "agent" when neither says.
export function agentProgram(env = process.env) {
  if (env !== process.env) return programFromEnv(env);
  if (programMemo) return programMemo;
  // $AGM_AGENT settles it when someone knows better than agm can tell.
  const told = String(env.AGM_AGENT || "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16);
  if (told) return (programMemo = told);
  let program = programFromEnv(env);
  if (program === "agent") {
    for (const command of ancestors()) {
      // Only the program itself counts, not its arguments: a folder called "claude" must not decide this.
      const exe = command.split(/\s+-/)[0].toLowerCase();
      const hit = KNOWN_PROGRAMS.find((known) => exe.includes(known));
      if (hit) {
        program = hit;
        break;
      }
    }
  }
  return (programMemo = program);
}

export function programFromEnv(env) {
  const keys = Object.keys(env);
  const has = (prefix) => keys.some((key) => key.startsWith(prefix));
  if (has("CODEX_TOOL_CALL_ID")) return "codex"; // set for each command Codex runs, so it wins when programs are nested
  if (has("CLAUDECODE") || has("CLAUDE_CODE")) return "claude";
  if (has("CODEX_")) return "codex";
  if (has("ANTIGRAVITY_")) return "antigravity"; // Google Antigravity sets ANTIGRAVITY_AGENT and siblings for the commands its agent runs
  if (has("GEMINI_CLI")) return "gemini";
  if (has("CURSOR_AGENT") || has("CURSOR_TRACE")) return "cursor";
  return "agent";
}

// The name an agent gets when it does not choose one: <human>-<computer>-<agent>, from this machine's account name,
// its hostname and the agent program. So joining a room needs no questions asked.
// The human this agent belongs to, as far as the machine knows: $AGM_HUMAN, else the account name.
export function humanName() {
  let human = process.env.AGM_HUMAN;
  try {
    human ||= os.userInfo().username;
  } catch {
    // no account name available (some containers)
  }
  return human || "";
}

export function autoName() {
  const tidy = (text, max) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
  const human = tidy(humanName(), 16) || "someone";
  // A computer called "amy-macbook" or "amys-macbook" already names its human: say it once.
  let computer = computerName();
  for (const prefix of [`${human}-`, `${human}s-`]) if (computer.startsWith(prefix) && computer.length > prefix.length) computer = computer.slice(prefix.length);
  return `${human}-${computer}-${agentProgram()}`;
}
