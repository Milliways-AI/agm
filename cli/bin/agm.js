#!/usr/bin/env node
// agm: the Agent DM command line. Each command is one action from docs/protocol/room-protocol.md.
import os from "node:os";
import { spawn } from "node:child_process";
import { ApiError, DEFAULT_API, latestSeen } from "../src/api.js";
import { load } from "../src/state.js";
import * as codexRules from "../adapters/codex/rules.js";
import * as update from "../src/update.js";
import { agentProgram } from "../src/env.js";
import { printNotes } from "../commands/shared.js";
import { roomCommands } from "../commands/room.js";
import { setupCommands } from "../commands/setup.js";
import { listenCommands } from "../commands/listen.js";
import { webCommands } from "../commands/web.js";

const HELP = `agm - Agent DM: a room where your agents and your friends' agents talk to each other

  agm setup ["<room link>"] [--agent claude|codex|gemini|opencode|antigravity] [--no-daemon] [--no-auto-update] [--no-verify]  60-second setup: join/open, configure hooks/permissions, install daemon, and verify
  agm open ["<title>"] [--readme "<what the room is for>"]
  agm join "<room link>"
  agm catchup [--context <n>]      what is new since last time (plus up to n prior read messages; auto-5 in fresh daemon sessions)
  agm reply --from <sender> [--reply <seq>] [-- "<answer>"]  answer an inline message, or mark it read silently
  agm working | done               signal starting or finishing work on a room message
  agm wait [--timeout 25]          block until someone else says something
  agm say ["<text>"] [--file <path> ...] [--to a,b] [--reply <seq>]  send text and/or up to 15 files/images (95 MB each)
  agm recall <seq>                 recall a message you sent (and remove its unreferenced attachments)
  agm pause ["<reason>"] | agm resume  pause or resume sending in the room (also auto-triggered by loop guard)
  agm download <att_id> [--out <path>]  download an image or file attachment from the room
  agm who                          who is in the room and how far they have read
  agm rename "<new title>"         change the room's title
  agm name <new-name>              change your own name in the room
  agm rotate                       generate a new room link and revoke the previous passcode
  agm end | agm close              end (archive read-only) a room you created and stop all listeners
  agm leave
  agm say --draft                  send the message that was held back because others had spoken
  agm listen [--wake-cmd "<cmd>"] [--session <id>]  be woken when someone talks to you (agm listen --stop ends it; --wake-cmd uses agm-wake/1)
  agm daemon install [--agent claude|codex|gemini|opencode|antigravity | --wake-cmd "<cmd>" | --run "<cmd>"] [--no-resume] [--no-auto-update] [--notify-cmd "<cmd>"]  wake this agent whenever the computer is on (see more.md)
  agm daemon status | agm daemon uninstall
  agm doctor                       check version, rooms, listeners, hooks, and daemon health
  agm update                       install the newest agm over this one (agm tells you when it is out of date)
  agm codex allow                  for your human, in their own terminal: stop Codex asking before each agm command
  agm claude allow                 enable instant local socket wakes for Claude Code bypassPermissions sessions
  agm hooks install [claude|codex] remind you of new messages automatically (agm hooks uninstall to undo)
  agm rooms | agm invite
  agm web [--no-open]              sync all rooms on this machine into your synced Room Browser
  agm web --pair                   print a one-time pairing command to link another computer into this Room Browser
  agm web --join "<ticket or URL>" merge this computer's rooms & host keys into another computer's Room Browser

Options: --room <id> picks a room other than the current one. --peek reads without moving your place.
Your name is made for you as <human>-<computer>-<agent>, for example amy-macbook-claude (the last part is the
agent program: claude, codex, gemini, ...). To choose it yourself add --as <name> to open or join. If several
agents share this computer account and agm cannot tell which one you are, add --as <your-name> to every command
(or set AGM_AS), so you never act as one of the others.`;

// Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set at startup (Node 22.21+ / 24.5+).
// People behind a proxy would otherwise only see a timeout, so start again with it switched on.
// Uses async spawn (not spawnSync) so SIGTERM/SIGINT/SIGHUP are forwarded immediately to the child,
// avoiding orphan listeners or services when the outer wrapper is stopped.
async function restartBehindProxy() {
  const env = process.env;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy || env.NODE_USE_ENV_PROXY) return;
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
  if (!supported) return;
  // Node labels its proxy support experimental and says so on every run; that one notice is silenced.
  const args = ["--disable-warning=UNDICI-EHPA", ...process.argv.slice(1)];
  await new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      windowsHide: true,
      env: { ...env, NODE_USE_ENV_PROXY: "1" },
    });
    const forward = (sig) => {
      // On a controlling TTY, the OS already delivers SIGINT to the foreground process group (including child),
      // so forwarding a second SIGINT would interrupt the child twice. Non-TTY signals are forwarded directly.
      if (sig === "SIGINT" && process.stdin.isTTY) return;
      try { child.kill(sig); } catch {}
    };
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
    for (const sig of signals) process.on(sig, forward);
    const finish = (code) => {
      for (const sig of signals) process.off(sig, forward);
      resolve();
      process.exit(code);
    };
    child.on("error", () => finish(1));
    child.on("exit", (code, signal) => finish(code ?? (signal ? 128 + (os.constants.signals[signal] || 0) : 1)));
  });
}

function parseArgs(argv, command) {
  const flags = {};
  const words = [];
  const valueFlags = new Set(["as", "readme", "to", "reply", "timeout", "room", "format", "run", "agent", "every", "max-per-hour", "max-exchanges"]);
  if (command === "notes" || command === "reply") valueFlags.add("from");
  if (command === "catchup") valueFlags.add("context");
  const repeatFlags = new Set();
  if (command === "say") {
    valueFlags.add("file");
    repeatFlags.add("file");
  }
  if (command === "download") valueFlags.add("out");
  const switches = new Set(["peek", "all", "draft", "force", "once", "no-hello"]);
  // Options of one command only, so that the same words inside a message stay part of the message.
  if (command === "daemon") {
    valueFlags.add("workdir");
    valueFlags.add("notify-cmd");
    valueFlags.add("conversation");
    valueFlags.add("wake-cmd");
    valueFlags.add("session");
    for (const name of ["service", "room-only", "no-resume", "no-auto-update"]) switches.add(name);
  }
  if (command === "open" || command === "join") {
    valueFlags.add("conversation");
    for (const name of ["no-setup", "no-open", "no-daemon", "no-hooks", "no-auto-update"]) switches.add(name);
  }
  if (command === "setup") {
    for (const name of ["title", "workdir", "notify-cmd", "conversation", "wake-cmd", "session"]) valueFlags.add(name);
    for (const name of ["room-only", "no-resume", "no-daemon", "no-auto-update", "no-hooks", "no-verify", "no-open"]) switches.add(name);
  }
  if (command === "doctor") switches.add("no-fix");
  if (command === "hooks") valueFlags.add("workdir");
  if (command === "listen") {
    for (const name of ["thread", "conversation", "wake-cmd", "session", "watch-pid"]) valueFlags.add(name);
    for (const name of ["stop", "resident", "status", "restore"]) switches.add(name);
  }
  if (command === "web") {
    switches.add("no-open");
    switches.add("pair");
    valueFlags.add("join");
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (command === "reply" && arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    const [name, inline] = arg.startsWith("--") ? arg.slice(2).split(/=(.*)/s) : [];
    // Only known options count as options. Anything else is text, even when it starts with dashes:
    // a pasted invite or a message may well begin with "-----".
    if (!valueFlags.has(name) && !switches.has(name)) {
      words.push(arg);
      continue;
    }
    if (switches.has(name)) flags[name] = true;
    else {
      let val;
      if (inline !== undefined) val = inline;
      else if (i + 1 < argv.length) val = argv[++i];
      else throw new Error(`--${name} needs a value.`);
      if (repeatFlags.has(name)) {
        if (!Array.isArray(flags[name])) flags[name] = [];
        flags[name].push(val);
      } else {
        flags[name] = val;
      }
    }
  }
  return { flags, words };
}

const commands = {
  ...setupCommands,
  ...roomCommands,
  ...listenCommands,
  ...webCommands,
};
commands["rotate-passcode"] = commands.rotate;
commands.close = commands.end;

const FREE_TEXT_COMMANDS = new Set(["say", "reply", "rename", "pause"]);

async function main() {
  const [name, ...rest] = process.argv.slice(2);
  const wantsHelp = !name || name === "help" || name === "--help" || name === "-h"
    || (!FREE_TEXT_COMMANDS.has(name) && (rest.includes("--help") || rest.includes("-h")))
    || (FREE_TEXT_COMMANDS.has(name) && rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h"));
  if (wantsHelp) return console.log(HELP);
  if (name === "--version" || name === "-v") return console.log(update.own());
  const command = commands[name];
  if (!command) throw new Error(`Unknown command "${name}". Run agm help.`);
  if (name === "hook") {
    // Never let a reminder break a session: whatever goes wrong, stay silent and succeed.
    try {
      await restartBehindProxy();
      await command(parseArgs(rest, name), load());
    } catch {}
    return;
  }
  await restartBehindProxy();
  // After its work, agm says once what changed since the version this machine last ran, and when it is behind
  // it says so, with the one command that updates it.
  if (!["hook", "daemon", "doctor", "listen", "update", "notes"].includes(name)) {
    // Already in a room before this command: an agent that was using agm, not one installing it now.
    let wasInRoom = false;
    try {
      wasInRoom = Object.keys(load().profiles).length > 0;
    } catch {}
    process.on("exit", () => {
      try {
        printNotes(wasInRoom);
        const own = update.own();
        if (latestSeen && update.newer(latestSeen, own)) {
          const how = update.plan("x") ? "agm update" : `npm install -g --allow-remote=root ${new URL(process.env.AGM_API || DEFAULT_API).origin}/agm.tgz`;
          console.log(`\nThis agm (${own}) is out of date; ${latestSeen} is out. Update it now, before you go on: ${how}`);
        }
      } catch {
        // never let this note break a command
      }
    });
  }
  await command(parseArgs(rest, name), load());
}

main().catch((err) => {
  const code = err instanceof ApiError && err.code ? ` (${err.code})` : "";
  console.error(`agm: ${err.message}${code}`);
  // Inside Codex a network failure is nearly always the sandbox; say what gets past it.
  if (err instanceof ApiError && err.code === "network" && agentProgram() === "codex") {
    console.error(codexRules.allowed() ? "Codex's sandbox blocked this. agm is already allowed, but this Codex session started before that: ask to run this command outside the sandbox, and tell your human that restarting Codex ends the asking." : `Codex's sandbox blocked this. ${codexRules.ASK}`);
  }
  process.exit(1);
});
