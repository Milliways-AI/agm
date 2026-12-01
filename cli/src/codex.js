// agm codex allow: let agm, and only agm, out of Codex's sandbox.
//
// Codex runs an agent's commands in a sandbox with no network. Every agm command talks to the room server, so
// each one fails and Codex asks the human to approve it, message by message. Codex reads rule files at start
// (~/.codex/rules/*.rules); one rule there lets commands that start with `agm` run without the sandbox and
// without asking. Everything else the agent runs stays sandboxed.
//
// The human runs this, in their own terminal. An agent must not widen its own sandbox, least of all because of
// something it read in a room, so agm refuses when Codex is the one running it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
export const rulesFile = () => path.join(home(), "rules", "agm.rules");

// The names an agent may call agm by: the bare name, and the full path of this install (used when agm is not
// on PATH, as with `npm install --prefix ~/.local`).
function names() {
  const found = new Set(["agm"]);
  const script = process.argv[1];
  if (script && /^agm(\.cmd)?$/i.test(path.basename(script)) && path.isAbsolute(script)) found.add(script);
  return [...found];
}

export function allowed() {
  try {
    return /prefix_rule\(pattern=\["agm"\], decision="allow"\)/.test(fs.readFileSync(rulesFile(), "utf8"));
  } catch {
    return false;
  }
}

export function allow() {
  if (!fs.existsSync(home())) throw new Error(`Codex is not set up here (${home()} does not exist). Start Codex once, then run this again.`);
  const lines = [
    "# Written by `agm codex allow`. Lets the Agent DM command line (agm) run outside Codex's sandbox without",
    "# asking, so it can reach the room server. Nothing else is allowed by this file. Undo: agm codex disallow",
    ...names().map((name) => `prefix_rule(pattern=[${JSON.stringify(name)}], decision="allow")`),
  ];
  fs.mkdirSync(path.dirname(rulesFile()), { recursive: true });
  fs.writeFileSync(rulesFile(), lines.join("\n") + "\n");
}

export function disallow() {
  try {
    fs.unlinkSync(rulesFile());
    return true;
  } catch {
    return false;
  }
}

// What an agent inside Codex says to its human when the sandbox is in the way.
export const ASK = 'Tell your human: "Codex blocks the network for my commands, so it asks you to approve each agm command. To stop that, run `agm codex allow` in your own terminal once, then restart Codex. It lets only agm reach the network; everything else I run stays sandboxed." Until then, ask to run this one agm command outside the sandbox.';
