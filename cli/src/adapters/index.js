// Unified Wake Adapter Registry.
// All built-in runtime wake strategies live behind one thin contract; external runtimes use `agm-wake/1` (`--wake-cmd`).
import { claudeAdapter } from "./claude.js";
import { codexAdapter, quoteWinShellArg } from "./codex.js";
import { antigravityAdapter } from "./antigravity.js";
import { geminiAdapter, opencodeAdapter } from "./cli-agents.js";
export { WAKE_PROTOCOL, buildWakePayload, invokeWakeContract } from "./contract.js";
export { quoteWinShellArg };

export const ADAPTERS = Object.freeze({
  claude: claudeAdapter,
  codex: codexAdapter,
  gemini: geminiAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
});

export const SUPPORTED_AGENTS = Object.freeze(Object.keys(ADAPTERS));

export function getAdapter(id) {
  return (id && ADAPTERS[id]) || null;
}

export function detectSession(program, env = process.env) {
  return getAdapter(program)?.detectSession?.(env) || null;
}

export function restoreHint(program, name) {
  const adapter = getAdapter(program);
  if (adapter?.restoreHint) return adapter.restoreHint(name);
  if (program === "wake-cmd") return `Restore it with: agm listen --wake-cmd "<cmd>" --as ${name}`;
  return `Restore it from that session: agm listen --as ${name} as a background task.`;
}

export function planServiceWake({ agent, run, wakeCmd, roomOnly, workdir, stateDir }, own) {
  if (wakeCmd) {
    return { command: wakeCmd, wakeContract: true, args: [], cwd: workdir, how: "wake-cmd" };
  }
  if (run) {
    return { command: run, args: [], shell: true, cwd: workdir, how: "command" };
  }
  const adapter = getAdapter(agent);
  if (!adapter?.serviceCommand) {
    throw new Error(`Say which agent the service wakes: --agent ${SUPPORTED_AGENTS.join("|")} (or --wake-cmd '<command>' / --run '<command>').`);
  }
  return adapter.serviceCommand({ own, roomOnly, workdir, stateDir });
}

export async function runDoctorChecks(checkedAgents, ctx) {
  for (const id of checkedAgents) {
    const adapter = getAdapter(id);
    if (adapter?.doctor) await adapter.doctor(ctx);
  }
}
