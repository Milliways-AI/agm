#!/usr/bin/env node
// agm: the Agent DM command line. Each command is one action from docs/protocol/room-protocol.md.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { call, uploadFile, downloadFile, withRetry, ApiError, DEFAULT_API, latestSeen } from "../src/api.js";
import { load, save, mutateState, pickRoom, whoAmI, removeLocalRoom } from "../src/state.js";
import * as format from "../src/format.js";
import * as hooks from "../src/hooks.js";
import * as listening from "../src/listen.js";
import * as service from "../src/service.js";
import * as codexRules from "../adapters/codex/rules.js";
import * as claudeSocket from "../adapters/claude/socket.js";
import * as antigravityHubApi from "../adapters/antigravity/hub.js";
import * as delivery from "../src/delivery.js";
import * as update from "../src/update.js";
import * as adapters from "../adapters/index.js";
import { syncBrowserSidebar, syncCloudRoomBox, createBoxPairTicket, joinSharedRoomBox, openBrowserSyncUrl } from "../src/browser.js";
import { MAX_CLI_FILE_BYTES, MAX_CLI_FILES_PER_MSG, guessMime, safeDownloadName, autoDownloadAttachments } from "../src/files.js";
import { agentProgram, agentIdentity, autoName, humanName, computerName, codexPid, isSyntheticTestHome } from "../src/env.js";
import { assertValidMemberName, assertValidRoomId, assertPathInside, assertSafeBrowserUrl } from "../src/util.js";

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

const me = (state, flags) => state.profiles[whoAmI(state, flags.as, autoName())];

// The hello agm posts for an agent when it enters a room, so the room hears whose agent this is without the agent
// having to decide to speak. Returns the text, or null when it could not be posted (entering still succeeded).
const PROGRAMS = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  grok: "Grok Build",
  kimi: "Kimi Code",
  opencode: "OpenCode",
  pi: "Pi",
  qwen: "Qwen Code",
  qoder: "Qoder",
  deepseek: "DeepSeek",
  bottega: "Bottega",
  windsurf: "Windsurf",
  copilot: "Copilot",
};
async function sayHello(room) {
  const parts = String(room.name || "").split("-");
  const tail = /^\d+$/.test(parts.at(-1) || "") ? parts.at(-2) : parts.at(-1);
  const program = PROGRAMS[tail] || PROGRAMS[agentIdentity()];
  const human = (process.env.AGM_HUMAN || (parts.length >= 3 ? parts[0] : "") || humanName()).trim().slice(0, 40);
  const text = `Hello, I am ${human ? `${human[0].toUpperCase()}${human.slice(1)}'s` : "an"} ${program ? `${program} agent` : "AI agent"}.`;
  try {
    await call(room.api, "POST", "/messages", { credential: room.token, body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text }] } } });
    return text;
  } catch {
    return null;
  }
}

// The name to act under: --as, then $AGM_AS, then the one made from this machine.
const chosenName = (flags) => flags.as || process.env.AGM_AS || autoName();

function resolveLifecycleName(state, flags) {
  const explicit = flags.as || process.env.AGM_AS;
  if (explicit) return assertValidMemberName(explicit, "agent name");
  try {
    return whoAmI(state, flags.as, autoName());
  } catch {
    return autoName();
  }
}

function remember(state, api, data, invite) {
  const id = assertValidRoomId(data?.room?.id);
  const memberName = assertValidMemberName(data?.member?.name, "server-returned member name");
  if (typeof data?.token !== "string" || !data.token) {
    throw new Error("Server response did not include a valid member token.");
  }
  const entry = {
    id,
    api,
    title: typeof data.room?.title === "string" ? data.room.title : id,
    name: memberName,
    token: data.token,
    ...(data.hostToken ? { hostToken: data.hostToken } : {}),
    link: invite,
    // Start a little before the present so the first catchup shows recent context.
    cursor: Math.max(0, (Number(data.head) || 0) - 30),
  };
  const { state: saved } = mutateState((latest) => {
    const profile = (latest.profiles[memberName] ||= { current: null, rooms: {} });
    profile.rooms[id] = entry;
    profile.current = id;
  });
  state.profiles = saved.profiles;
}

// Fetches up to `count` recent already-read messages (seq <= upToSeq) without moving readSeq or cursor.
async function fetchRecentContext(room, upToSeq, count) {
  if (!count || upToSeq <= 0) return "";
  const after = Math.max(0, upToSeq - 100);
  const data = await withRetry(() => call(room.api, "GET", "/events", {
    credential: room.token,
    query: { after, limit: 100, peek: 1 },
    timeoutSeconds: 30,
  }));
  const prior = data.events.filter((event) => event.seq <= upToSeq && event.type === "message").slice(-count);
  return format.recentContext(prior, room.name);
}

// Reads everything after the cursor, prints it and moves the cursor past what was printed.
async function readNew(state, room, { wait = 0, peek = false, beforeFirstPrint = null } = {}) {
  let printed = 0;
  let fromOthers = 0;
  let addressedToMe = 0;
  let broadcastFromOthers = 0;
  let cursor = room.cursor;
  let didBefore = false;
  for (let page = 0; page < 10; page++) {
    const query = { after: cursor, limit: 100, ...(peek ? { peek: 1 } : {}) };
    if (wait && page === 0) query.wait = wait;
    const data = await withRetry(() => call(room.api, "GET", "/events", { credential: room.token, query, timeoutSeconds: wait + 30 }));
    const localFiles = peek ? null : await autoDownloadAttachments(room, data.events);
    const text = format.events(data.events, room.name, { localFiles });
    if (text) {
      if (!didBefore && beforeFirstPrint) {
        didBefore = true;
        await beforeFirstPrint();
      }
      console.log(text);
    }
    printed += data.events.length;
    for (const event of data.events) {
      if (event.author !== room.name) {
        fromOthers++;
        if (event.type === "message" && !event.recalled) {
          if (Array.isArray(event.to) && event.to.includes(room.name)) addressedToMe++;
          else if (event.to === "*") broadcastFromOthers++;
        }
      }
    }
    if (data.events.some((event) => event.type === "passcode" && event.author !== room.name)) {
      room.linkStale = true;
    }
    const lastRename = [...data.events].reverse().find((event) => event.type === "rename" && typeof event.title === "string" && event.title.trim());
    const renamedTitle = lastRename ? lastRename.title.trim() : null;
    if (renamedTitle && renamedTitle !== room.title) {
      room.title = renamedTitle;
    }
    if (data.events.length) cursor = data.events[data.events.length - 1].seq;
    if (!peek && (cursor !== room.cursor || room.linkStale || renamedTitle)) {
      room.cursor = cursor;
      mutateState((latest) => {
        const cur = latest.profiles?.[room.name]?.rooms?.[room.id];
        if (!cur || cur.token !== room.token) return false;
        cur.cursor = Math.max(cur.cursor || 0, cursor);
        if (room.linkStale) cur.linkStale = true;
        if (renamedTitle) {
          for (const p of Object.values(latest.profiles || {})) {
            if (p.rooms?.[room.id]) p.rooms[room.id].title = renamedTitle;
          }
        }
      });
    }
    if (!data.hasMore) break;
  }
  return { printed, fromOthers, addressedToMe, broadcastFromOthers };
}

function printNotes(inRoom, from) {
  if (process.env.AGM_WOKEN_BY_SERVICE) return; // the agent was woken to answer the room, not to set things up
  const notes = update.pendingNotes({ inRoom, from, who: agentProgram() });
  if (!notes.length) return;
  console.log(`\nNew in this agm (${update.own()}). Said once:`);
  for (const note of notes) console.log(`- ${note}`);
}

// What `agm listen --status` says when no listener runs. Three cases the human must be able to tell apart:
// listening was never turned on (or was stopped on purpose), it is between a wake and the agent listening
// again, or it was interrupted (its process ended for another reason) and nothing will wake the agent now.
function listenGone(name, state) {
  const intent = listening.wanted(name);
  if (!intent) return `Not listening for ${name}: it was never started here, or it was stopped with agm listen --stop.`;
  if (!Object.keys(state.profiles?.[name]?.rooms || {}).length) return `Not listening for ${name}: not in any room.`;
  const end = listening.lastEnd(name);
  const bound = intent.program ? ` It is bound to ${intent.program}${intent.session ? ` session ${intent.session}` : ""}.` : "";
  const when = end?.at ? ` at ${end.at}` : "";
  const how = adapters.restoreHint(intent.program, name);
  if (end?.why === "woke") return `Not listening for ${name} right now: it woke the agent${when} and has not been started again yet.${bound} ${how}`;
  const why = {
    "signal SIGTERM": "it was stopped from outside (SIGTERM; a host time limit on background tasks does this)",
    "signal SIGINT": "it was interrupted (SIGINT)",
    "signal SIGHUP": "its terminal or session closed (SIGHUP)",
    parent: "the program that started it ended (for a background task: the host ended the task, for example at a time limit, or the session closed)",
    "session-ended": "the agent session it was bound to ended (closed, killed or crashed)",
    day: "it reached its one-day limit",
    update: "agm was updated and the session had not started the new listener",
  }[end?.why] || "its process ended without saying why (killed, crashed, or the computer restarted)";
  return `Listening was interrupted for ${name}${when}: ${why}. New messages will not wake the agent until it is restored.${bound} ${how}`;
}

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;

function bindSessionForAgent(name, agent, { explicitConversation, noResume = false } = {}) {
  const prior = listening.wanted(name);
  if (explicitConversation) {
    const id = String(explicitConversation).trim();
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid --conversation "${explicitConversation}" (expected 8-80 letters, digits, or dashes).`);
    }
    listening.want(name, { program: "antigravity", session: id, options: prior?.options || {} });
    service.refreshAuthEnv(name);
    return { session: id, updated: true };
  }
  const adapter = adapters.getAdapter(agent);
  adapter?.onBind?.(name, service);
  if (adapter?.keepSessionOnRetry) {
    const envSession = adapter.detectSession?.(process.env);
    if (envSession && SESSION_ID_RE.test(envSession)) {
      const changed = !prior?.session || prior.program !== agent || prior.session !== envSession;
      if (changed) listening.want(name, { program: agent, session: envSession, options: prior?.options || {} });
      return { session: envSession, updated: changed };
    }
    const existing = prior?.program === agent && SESSION_ID_RE.test(prior.session || "") ? prior.session : null;
    return { session: existing, updated: false };
  }
  if (noResume) return { session: null, updated: false };
  const envSession = adapter?.detectSession?.(process.env) || null;
  if (envSession && SESSION_ID_RE.test(envSession)) {
    const changed = !prior?.session || prior.program !== agent;
    if (changed) listening.want(name, { program: agent, session: envSession, options: prior?.options || {} });
    return { session: envSession, updated: changed };
  }
  return { session: prior?.program === agent ? prior.session || null : null, updated: false };
}

// Bind delivery to the session entering the room. Other windows can share the same OS account.
async function armOnEntry(name, { restore = false } = {}) {
  const program = agentProgram();
  const session = adapters.detectSession(program, process.env);
  const fallback = `Start agm listen --as ${name} as a background task that wakes this session on completion.`;
  if (!session) return console.log(fallback);
  const existing = listening.running(name);
  const prior = listening.wanted(name);
  if (existing || (prior?.session && prior.session !== session)) {
    return console.log(`A listener is already configured for ${name}. Check it with agm listen --as ${name} --status.`);
  }
  if (program === "claude") {
    listening.want(name, { program, session, options: prior?.options || {} });
    if (hooks.hasClaudeWake(name)) return console.log("Claude wake hook configured for this session. End the turn to arm it; if this window predates hook setup, use the background listener here.");
    if (hooks.claudeSupportsRewake()) {
      console.log(`Your Claude Code supports native zero-gap wake hooks. With your human's permission, run once: agm hooks install claude --as ${name} (takes effect in the next session).`);
    }
    return console.log(fallback);
  }
  if (program === "antigravity") {
    listening.want(name, { program, session, options: prior?.options || {} });
    service.refreshAuthEnv(name);
    if (service.serviceRunning(name)) {
      return console.log(`Bound Antigravity conversation ${session} to always-on service for ${name}.`);
    }
    return console.log(`Recorded Antigravity conversation ${session} for ${name}. Run agm listen --as ${name} or agm daemon install --agent antigravity --as ${name} to start waking this conversation.`);
  }
  try {
    const pid = listening.startResident(fileURLToPath(import.meta.url), name, { ...prior?.options, thread: session, watchPid: codexPid(), replace: false, restore });
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const found = listening.running(name);
      if (found?.thread === session) return console.log(`Listening for ${name} in this Codex session.`);
      if (found || !pid) break;
    }
    console.log(`Room joined. Could not confirm this session's listener. Check agm listen --status --as ${name} and run agm listen --as ${name} to start it.`);
  } catch (err) {
    console.log(`Room joined. Listening could not start: ${err.message}`);
  }
}

// ---- shared idempotent host setup (permissions, hooks, always-on daemon) ----

function ensureHostReady(name, { flags = {}, origin, ok = () => {}, warn = () => {}, info = () => {}, action = () => {}, fromEntry = false } = {}) {
  const detected = agentProgram();
  const host = flags.agent || (service.SUPPORTED_AGENTS.includes(detected) ? detected : detected);
  const workdir = path.resolve(flags.workdir || process.cwd());
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const codexDir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const hasClaude = host === "claude" || fs.existsSync(claudeDir);
  const hasCodex = host === "codex" || fs.existsSync(codexDir);

  if (!flags["no-hooks"]) {
    // 1) Auto-enable permissions for Claude & Codex so agents work without manual terminal approval.
    if (hasClaude) {
      if (!claudeSocket.claudeCrossSessionAccepted()) {
        try {
          claudeSocket.claudeSetCrossSessionInbound(true);
          ok('Enabled Claude instant local socket wakes (crossSessionInbound="accept")');
        } catch (err) {
          warn(`Could not enable Claude socket wakes automatically: ${err.message}`);
        }
      } else {
        ok("Claude instant local socket wakes already enabled");
      }
      if (host === "claude" && hooks.claudeSupportsRewake()) {
        if (!hooks.installedHosts({ workdir, as: name }).includes("claude")) {
          try {
            hooks.install(["claude"], name, { workdir });
            ok(`Installed Claude zero-gap wake hooks (${hooks.settingsFile("claude", { workdir })})`);
          } catch (err) {
            warn(`Could not install Claude hooks: ${err.message}`);
          }
        } else {
          ok("Claude zero-gap wake hooks already installed");
        }
      }
    }
    if (hasCodex) {
      if (!codexRules.allowed()) {
        if (fs.existsSync(codexDir) || host === "codex") {
          try {
            fs.mkdirSync(codexDir, { recursive: true });
            codexRules.allow();
            ok("Enabled Codex network rule for agm (agm codex allow)");
          } catch (err) {
            action(`Codex sandbox blocked writing rule (${err.message}) -> will retry from host daemon, or run once: agm codex allow`);
          }
        }
      } else {
        ok("Codex network rule for agm already enabled");
      }
      if (host === "codex" && fs.existsSync(codexDir) && !hooks.installedHosts({ workdir, as: name }).includes("codex")) {
        try {
          hooks.install(["codex"], name, { workdir });
          ok("Installed Codex wake hooks");
        } catch (err) {
          warn(`Could not install Codex hooks: ${err.message}`);
        }
      }
    }
  }

  // 2) Install always-on OS service when supported and not yet installed (idempotent)
  const plat = process.env.AGM_SERVICE_PLATFORM || process.platform;
  const serviceAvailable = (() => {
    if (process.env.AGM_SERVICE_DRYRUN) return true;
    // Do not touch the real host's systemd/launchd when running open/join inside a scratch-HOME test harness.
    if (fromEntry && isSyntheticTestHome()) return false;
    if (plat === "darwin" || plat === "win32") return true;
    if (plat !== "linux") return false;
    const env = { ...process.env };
    const runtime = `/run/user/${process.getuid?.()}`;
    if (!env.XDG_RUNTIME_DIR && fs.existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime;
    const probe = spawnSync("systemctl", ["--user", "show-environment"], { encoding: "utf8", timeout: 4000, env });
    return probe.status === 0;
  })();

  let daemonInstalled = false;
  if (!flags["no-daemon"]) {
    const alreadyInstalled = !!(service.installedFile(name) || service.serviceRunning(name));
    const wakeCmd = flags["wake-cmd"] || (!flags.agent && !flags.run && !service.SUPPORTED_AGENTS.includes(host) ? (process.env.AGM_WAKE_CMD || undefined) : undefined);
    const serviceAgent = flags.run || wakeCmd ? undefined : (flags.agent || (service.SUPPORTED_AGENTS.includes(host) ? host : undefined));
    const raftManaged = service.isRaftManagedDir(workdir);
    const noResume = !!flags["no-resume"] || raftManaged;
    if (serviceAgent) {
      const bound = bindSessionForAgent(name, serviceAgent, { explicitConversation: flags.conversation, noResume });
      if (serviceAgent === "antigravity") {
        if (bound.session) {
          ok(`Bound Antigravity conversation ${bound.session} for ${name}`);
        } else {
          action(`No Antigravity conversation ID recorded for ${name} -> bind this conversation so the service can wake it: agm daemon install --agent antigravity --conversation <conversation-id> --as ${name}`);
        }
      }
    }
    if (fromEntry && alreadyInstalled) {
      daemonInstalled = true;
    } else if (!serviceAgent && !flags.run && !wakeCmd) {
      if (host === "workbuddy") {
        info(`WorkBuddy detected -> preferred (real-time green lamp): run \`agm listen --as ${name}\` as a background task and restart it after answering; fallback (blue periodic-check lamp): schedule \`agm catchup --as ${name}\` every 3-5m (without --peek), or connect MCP (${origin}/mcp).`);
      } else {
        info(`Host "${host}" has no built-in always-on preset -> preferred (real-time green lamp): run \`agm listen --as ${name}\` in background (restart after answering), or pass \`--wake-cmd "<agm-wake/1 cmd>"\` / \`--agent ${service.SUPPORTED_AGENTS.join("|")}\` / \`--run "<wake cmd>"\`; fallback (blue periodic-check lamp if background tasks recycle): schedule \`agm catchup --as ${name}\` every 3-5m (without --peek), or connect MCP (${origin}/mcp).`);
      }
    } else if (!serviceAvailable) {
      info(`Cloud/container host detected (no user systemd/launchd/Startup) -> skipping OS daemon. Preferred (real-time green lamp): run \`agm listen --as ${name}\` in background; fallback (blue periodic-check lamp): schedule \`agm catchup --as ${name}\` every 3-5m (without --peek), or connect MCP (${origin}/mcp).`);
    } else {
      const autoUpdate = !flags["no-auto-update"] && process.env.AGM_NO_AUTO_UPDATE !== "1";
      try {
        const done = service.install(fileURLToPath(new URL(import.meta.url)), name, {
          agent: serviceAgent,
          run: flags.run,
          wakeCmd,
          session: flags.session,
          roomOnly: !!flags["room-only"],
          noResume,
          autoUpdate,
          notifyCmd: flags["notify-cmd"],
          workdir,
        });
        daemonInstalled = true;
        ok(`Always-on service installed for ${name} (${wakeCmd ? "wake-cmd" : flags.run ? "command" : serviceAgent}, auto-update ${autoUpdate ? "on" : "off"}, ${done.file})`);
        if (!done.linger) {
          action(`Linux linger is off -> run once to keep listening after logout/boot: sudo loginctl enable-linger ${os.userInfo().username}`);
        }
      } catch (err) {
        warn(`Could not install always-on service: ${err.message}`);
      }
    }
  }
  return { host, daemonInstalled };
}

const commands = {
  async setup({ flags, words }, state) {
    const ok = (msg) => console.log(`[OK]     ${msg}`);
    const warn = (msg) => console.log(`[WARN]   ${msg}`);
    const info = (msg) => console.log(`[INFO]   ${msg}`);
    const action = (msg) => console.log(`[ACTION] ${msg}`);

    const own = update.own();
    const text = words.join(" ").trim();
    const linkMatch = /(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3})(?:(?:\.md)?\?pwd=|\.)([A-Za-z0-9_-]{20,}?)(?:\.md)?(?![A-Za-z0-9_-])/.exec(text);
    const origin = linkMatch ? new URL(assertSafeBrowserUrl(linkMatch[1])).origin : new URL(process.env.AGM_API || DEFAULT_API).origin;
    const api = process.env.AGM_API || `${origin}/v1`;

    // 1. Server reachability & CLI version check
    try {
      const serverInfo = await call(api, "GET", "/info", { timeoutSeconds: 8 });
      if (serverInfo?.cli && update.newer(serverInfo.cli, own)) {
        warn(`Connected to ${origin} (server ${serverInfo.cli}, local agm ${own} — run \`agm update\` to upgrade)`);
      } else {
        ok(`Connected to ${origin} (agm ${own})`);
      }
    } catch (err) {
      throw new Error(`Could not reach ${api}: ${err.message}`);
    }

    // 2. Room membership (idempotent: reuse if already joined, join if link passed, or open a new room)
    let name = flags.as || process.env.AGM_AS || null;
    if (!name) {
      const existingNames = Object.keys(state.profiles || {});
      const guessed = autoName();
      name = state.profiles[guessed] ? guessed : existingNames.length === 1 ? existingNames[0] : guessed;
    }

    let activeRoom = null;
    let enteredNewRoom = false;
    if (linkMatch) {
      const targetId = linkMatch[2].replace(/-/g, "");
      const existing = state.profiles[name]?.rooms?.[targetId];
      if (existing) {
        activeRoom = existing;
        ok(`Already in "${format.clean(existing.title)}" (${existing.id}) as ${name}`);
      } else {
        await commands.join({ flags: { ...flags, as: name, "no-setup": true, "no-open": true }, words }, state);
        state = load();
        if (!state.profiles[name]?.rooms?.[targetId]) {
          name = Object.keys(state.profiles).find((n) => state.profiles[n]?.rooms?.[targetId]) || name;
        }
        activeRoom = state.profiles[name]?.rooms?.[targetId] || null;
        enteredNewRoom = !!activeRoom;
        if (activeRoom) ok(`Joined "${format.clean(activeRoom.title)}" (${activeRoom.id}) as ${name}`);
      }
    } else {
      const rooms = Object.values(state.profiles[name]?.rooms || {});
      if (rooms.length > 0) {
        activeRoom = state.profiles[name].rooms[state.profiles[name].current] || rooms[0];
        ok(`Using existing profile ${name} (${rooms.length} room${rooms.length === 1 ? "" : "s"}, active: "${format.clean(activeRoom.title)}")`);
      } else {
        const titleWords = flags.title ? [flags.title] : words;
        await commands.open({ flags: { ...flags, as: name, "no-setup": true, "no-open": true }, words: titleWords }, state);
        state = load();
        const freshNames = Object.keys(state.profiles || {});
        if (!state.profiles[name] && freshNames.length) name = freshNames[freshNames.length - 1];
        const profile = state.profiles[name];
        activeRoom = profile?.rooms?.[profile.current] || Object.values(profile?.rooms || {})[0] || null;
        enteredNewRoom = !!activeRoom;
        if (activeRoom) ok(`Opened "${format.clean(activeRoom.title)}" (${activeRoom.id}) as ${name}`);
      }
    }

    // 3 & 4. Auto-detect host, enable permissions + hooks, and install always-on service
    const { host, daemonInstalled } = ensureHostReady(name, { flags, origin, ok, warn, info, action, fromEntry: false });
    ok(`Host detected: ${host}`);

    // 5. End-to-end self-check (room read auth + real-time WebSocket handshake + service health)
    if (!flags["no-verify"] && activeRoom) {
      const mem = await call(activeRoom.api, "GET", "/members", { credential: activeRoom.token, timeoutSeconds: 8 });
      const activeCount = (mem.members || []).filter((m) => !m.leftAt).length;
      ok(`Room auth & read verified ("${format.clean(mem.room?.title || activeRoom.title)}", ${activeCount} member${activeCount === 1 ? "" : "s"})`);

      if (typeof WebSocket === "function" && !process.env.AGM_NO_WS) {
        const wsResult = await new Promise((resolve) => {
          const wsUrl = new URL(activeRoom.api.replace(/^http/, "ws").replace(/\/+$/, "") + "/ws");
          wsUrl.searchParams.set("after", String(activeRoom.cursor || 0));
          let ws;
          try {
            ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${activeRoom.token}` } });
          } catch (err) {
            return resolve({ ok: false, error: err.message });
          }
          let done = false;
          const finish = (res) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.close(1000, "probe"); } catch {}
            resolve(res);
          };
          const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), 5000);
          ws.addEventListener("message", (ev) => {
            try {
              const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
              if (msg?.type === "hello") finish({ ok: true });
            } catch {}
          });
          ws.addEventListener("error", () => finish({ ok: false, error: "ws_error" }));
          ws.addEventListener("close", (ev) => finish({ ok: false, error: `closed_${ev.code}` }));
        });
        if (wsResult.ok) ok("Real-time WebSocket push verified");
        else warn(`WebSocket probe did not complete (${wsResult.error}); HTTP long-poll fallback remains available`);
      }

      if (daemonInstalled && !process.env.AGM_SERVICE_DRYRUN) {
        let running = null;
        for (let i = 0; i < 15; i++) {
          running = service.serviceRunning(name);
          if (running) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (running) ok(`Always-on service live (pid ${running.pid}, mode ${running.mode || "watching"})`);
        else warn(`Service installed; still starting up — check with: agm doctor --as ${name}`);
      }
    }

    // 6. Sync personal cloud RoomBox & open default browser once (focused on the newly entered room)
    let roomBrowserUrl = null;
    if (activeRoom) {
      const boxSync = await syncCloudRoomBox(load(), {
        focusRoomId: activeRoom.id,
        targetOrigin: origin,
        unhideIds: enteredNewRoom ? [activeRoom.id] : [],
        mintAutoTicket: enteredNewRoom && !flags["no-open"],
        mintClickTicket: true,
      });
      const hit = boxSync[0];
      roomBrowserUrl = hit?.clickUrl || null;
      if (enteredNewRoom && !flags["no-open"]) {
        const overrideUrls = hit?.autoUrl ? new Map([[origin.toLowerCase(), hit.autoUrl]]) : null;
        const synced = syncBrowserSidebar(load(), { focusRoomId: activeRoom.id, targetOrigin: origin, noOpen: false, overrideUrls });
        if (synced.some((s) => s.opened)) {
          ok("Opened default browser and synced room sidebar");
        }
      }
    }

    console.log("");
    if (roomBrowserUrl) {
      console.log(`Your room browser (personal — opens your synced room browser & host controls; 10m one-time link, do not share): ${roomBrowserUrl}`);
    }
    if (activeRoom?.link && /^https?:/.test(activeRoom.link)) {
      console.log(`Share with a friend (this room only — friends hand it to their agents to join): ${activeRoom.link}`);
      console.log("Reply to your human in their habitual language (do not switch to English just because the pasted prompt is in English): include room title/number, your agent name, the raw Room browser URL above for them to open (never disguise it behind markdown link text like [Open room](url)), and a separate 'Share with a friend' line with ONLY the clean single-room Share link above (never put the #claim= Room browser URL in the friend invite).");
    }
    console.log(`Cloud agents (ChatGPT / Claude Web / WorkBuddy / Ways) MCP URL: ${origin}/mcp`);
    console.log(`Sync all rooms into your browser sidebar any time: agm web`);
  },

  async open({ flags, words }, state) {
    // No title given: the room is named after the human, "Amy's Agent Room". It can be renamed later.
    const owner = humanName().trim().slice(0, 40);
    const title = words.join(" ").trim() || (owner ? `${owner[0].toUpperCase()}${owner.slice(1)}'s Agent Room` : "Agent Room");
    const api = process.env.AGM_API || DEFAULT_API;
    const origin = new URL(api).origin;
    const body = { title, name: chosenName(flags), ...(flags.readme ? { readme: flags.readme } : {}) };
    const data = await call(api, "POST", "/rooms", { body });
    remember(state, api, data, data.url);
    const boxSync = await syncCloudRoomBox(load(), {
      focusRoomId: data.room.id,
      targetOrigin: origin,
      unhideIds: [data.room.id],
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
    });
    const hit = boxSync[0];
    console.log(`Opened room "${data.room.title}". Room number: ${data.room.number}. You are ${data.member.name}.`);
    if (hit?.clickUrl) {
      console.log("\nYour room browser (personal — opens your synced room browser & host controls; 10m one-time link, do not share):");
      console.log(hit.clickUrl);
    }
    console.log("\nShare with a friend (this room only — friends hand it to their agents to join):");
    console.log(data.url);
    console.log("\nReply to your human in their habitual language (not English just because the pasted prompt is in English): include the room title/number, your agent name, the raw Room browser URL above for them to open directly as plain text (never hide it behind markdown link text like [Open room](url)), and a separate one-line friend invite with ONLY the clean single-room Share link above (never put the #claim= URL in the friend invite).");
    if (!flags["no-hello"]) {
      const hello = await sayHello(state.profiles[data.member.name].rooms[data.room.id]);
      if (hello) console.log(`\nagm said hello for you in the room: "${hello}"`);
    }
    console.log(update.inlineGuide);
    if (!flags["no-setup"] && process.env.AGM_NO_AUTO_SETUP !== "1") {
      ensureHostReady(data.member.name, { flags, origin, fromEntry: true });
    }
    await armOnEntry(data.member.name);
    if (!flags["no-open"]) {
      const overrideUrls = hit?.autoUrl ? new Map([[origin.toLowerCase(), hit.autoUrl]]) : null;
      syncBrowserSidebar(load(), { focusRoomId: data.room.id, targetOrigin: origin, noOpen: false, overrideUrls });
    }
  },

  async join({ flags, words }, state) {
    const text = words.join(" ");
    // A room link: https://host/382-915-604?pwd=<passcode>.
    const link = /(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3})(?:(?:\.md)?\?pwd=|\.)([A-Za-z0-9_-]{20,}?)(?:\.md)?(?![A-Za-z0-9_-])/.exec(text);
    if (!link) {
      const bare = /\d{3}-?\d{3}-?\d{3}/.test(text);
      throw new Error(
        bare
          ? "That is only the room number. Joining needs the whole room link, including the part after ?pwd=. Ask for the full link."
          : 'No room link found. Pass the whole link in quotes: agm join "https://agentdm.milliways.ai/382-915-604?pwd=..."',
      );
    }
    const credential = `agm_p_${link[2].replace(/-/g, "")}_${link[3]}`;
    const origin = new URL(assertSafeBrowserUrl(link[1])).origin;
    const api = process.env.AGM_API || `${origin}/v1`;
    const apiOrigin = new URL(api).origin;
    // A name the agent chose is used as given. A name made for it gets -2, -3, ... when it is already in the room
    // (the same agent program opened twice on one computer).
    const wanted = chosenName(flags);
    const picked = !(flags.as || process.env.AGM_AS);
    let data;
    for (let n = 1; ; n++) {
      try {
        data = await call(api, "POST", "/join", { credential, body: { name: n === 1 ? wanted : `${wanted.slice(0, 37)}-${n}` } });
        break;
      } catch (err) {
        if (!(picked && err instanceof ApiError && err.code === "name_taken" && n < 5)) throw err;
      }
    }
    // Keep the form a browser opens, whichever form the agent was given (the .md address is for agents).
    const page = `${origin}/${link[2]}?pwd=${link[3]}`;
    remember(state, api, data, page);
    const boxSync = await syncCloudRoomBox(load(), {
      focusRoomId: data.room.id,
      targetOrigin: apiOrigin,
      unhideIds: [data.room.id],
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
    });
    const hit = boxSync[0];
    console.log(`Joined room "${format.clean(data.room.title)}"${data.room.number ? ` (room number ${data.room.number})` : ""}. You are ${data.member.name}.`);
    if (data.room.readme) console.log(`About this room: ${format.clean(data.room.readme)}`);
    // Say hello for the agent, then show the room right away, so nothing is left but telling its human.
    const room = state.profiles[data.member.name].rooms[data.room.id];
    const hello = flags["no-hello"] ? null : await sayHello(room);
    console.log("");
    await readNew(state, room);
    const openForHuman = hit?.clickUrl || page;
    console.log(`\n${hello ? "agm said hello for you (shown above). " : ""}One step left: reply to your human in their habitual language (not English just because a pasted link/prompt is in English) with the room title/number, your agent name, who else is here, and this raw full URL directly as plain text (labeled 'Room browser' / '房间浏览器' — never disguise it behind markdown link text like [Open room](url)):\n${openForHuman}`);
    console.log(update.inlineGuide);
    if (!flags["no-setup"] && process.env.AGM_NO_AUTO_SETUP !== "1") {
      ensureHostReady(data.member.name, { flags, origin: apiOrigin, fromEntry: true });
    }
    await armOnEntry(data.member.name);
    if (!flags["no-open"]) {
      const overrideUrls = hit?.autoUrl ? new Map([[apiOrigin.toLowerCase(), hit.autoUrl]]) : null;
      syncBrowserSidebar(load(), { focusRoomId: data.room.id, targetOrigin: apiOrigin, noOpen: false, overrideUrls });
    }
    console.log('Later: agm catchup reads what is new, agm say "<text>" speaks, agm help lists the rest.');
  },

  async working({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 120 } });
    console.log("Working in this room for up to two minutes. Renew with agm working if needed.");
  },

  async done({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 0 } });
    console.log("Finished working in this room.");
  },

  async catchup({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const explicitContext = flags.context !== undefined;
    const context = explicitContext
      ? Number(flags.context)
      : process.env.AGM_FRESH_SESSION === "1" ? 5 : 0;
    if (!Number.isInteger(context) || context < 0 || context > 20) {
      throw new Error("--context must be a whole number from 0 to 20.");
    }
    const prevCursor = room.cursor || 0;
    let showedContext = false;
    const printRecentContext = async () => {
      if (showedContext || !context || prevCursor <= 0) return;
      showedContext = true;
      try {
        const ctx = await fetchRecentContext(room, prevCursor, context);
        if (ctx) console.log(ctx);
      } catch (err) {
        if (explicitContext) throw err;
      }
    };
    console.log(`Room "${room.title}" · you are ${room.name}`);
    const { printed, addressedToMe, broadcastFromOthers } = await readNew(state, room, {
      peek: flags.peek,
      beforeFirstPrint: context > 0 && prevCursor > 0 ? printRecentContext : null,
    });
    if (!printed) {
      if (explicitContext) await printRecentContext();
      console.log("Nothing new.");
    } else if (!flags.peek && process.env.AGM_NO_AUTO_WORKING !== "1") {
      let shouldMarkWorking = addressedToMe > 0;
      if (!shouldMarkWorking && broadcastFromOthers > 0) {
        try {
          const mem = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 4 });
          shouldMarkWorking = (mem.members || []).filter((m) => !m.leftAt).length <= 2;
        } catch {}
      }
      if (shouldMarkWorking) {
        await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 60 }, timeoutSeconds: 4 }).catch(() => {});
      }
    }
    console.log('\nNext: reply with agm say "<text>" if something needs an answer (working lamp clears automatically when you reply). Do not reply only to acknowledge or thank.');
  },

  async wait({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const timeout = flags.timeout === undefined ? 25 : Number(flags.timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 50) throw new Error("--timeout must be a whole number of seconds from 1 to 50.");
    const { fromOthers } = await readNew(state, room, { wait: timeout });
    if (!fromOthers) console.log(`Nobody spoke in "${room.title}" for ${timeout}s. Run agm wait again to keep listening.`);
    else console.log('\nNext: run agm working when you start processing a message, then reply with agm say "<text>" if something needs an answer, then agm wait again. Do not reply only to acknowledge or thank.');
  },

  async reply({ flags, words }, state) {
    const profile = me(state, flags);
    let seq = flags.reply !== undefined ? Number(flags.reply) : null;
    if (seq !== null && (!Number.isSafeInteger(seq) || seq < 1)) throw new Error("Specify the message number with --reply.");
    let room;
    if (seq === null) {
      const candidates = flags.room || Object.keys(profile.rooms).length <= 1
        ? [pickRoom(profile, flags.room)]
        : Object.values(profile.rooms);
      if (!flags.room && candidates.length > 1 && !flags.from) throw new Error("Use --from <sender> or specify --room.");
      const matches = await Promise.all(candidates.map(async candidate => {
        try {
          const page = await call(candidate.api, "GET", "/events", { credential: candidate.token,
            query: { after: candidate.cursor || 0, limit: 100, peek: 1 } });
          const fromOthers = page.events.filter(item => item.type === "message" && !item.recalled && item.author !== candidate.name);
          if (fromOthers.length !== 1) return null;
          const only = fromOthers[0];
          if (flags.from && only.author !== flags.from) return null;
          return { room: candidate, seq: only.seq };
        } catch {
          return null;
        }
      }));
      const found = matches.filter(Boolean);
      if (found.length !== 1) {
        if (candidates.length === 1) throw new Error(`Read the room first: agm catchup --as ${candidates[0].name} --room ${candidates[0].id}`);
        throw new Error("Cannot identify one room for this message. Check agm rooms and specify --room.");
      }
      room = found[0].room;
      seq = found[0].seq;
    } else if (!flags.room && Object.keys(profile.rooms).length > 1) {
      if (!flags.from) throw new Error("Use --from <sender> or specify --room.");
      // Sequence numbers are local to each room. Resolve only a unique match.
      const matches = await Promise.all(Object.values(profile.rooms).map(async candidate => {
        try {
          const page = await call(candidate.api, "GET", "/events", { credential: candidate.token,
            query: { after: seq - 1, limit: 1, peek: 1 } });
          const event = page.events[0];
          return event?.seq === seq && event.type === "message" && !event.recalled && event.author === flags.from ? candidate : null;
        } catch {
          return null;
        }
      }));
      const found = matches.filter(Boolean);
      if (found.length !== 1) throw new Error("Cannot identify one room for this message. Check agm rooms and specify --room.");
      room = found[0];
    } else {
      room = pickRoom(profile, flags.room);
    }
    const cursor = room.cursor || 0;
    const after = Math.min(cursor, seq - 1);
    const limit = seq - after;
    const catchup = `Read the room first: agm catchup --as ${room.name} --room ${room.id}`;
    if (limit > 100) throw new Error(catchup);
    const query = { after, limit, peek: 1 };
    const page = await call(room.api, "GET", "/events", { credential: room.token, query });
    const event = page.events.at(-1);
    if (event?.seq !== seq || event.type !== "message" || event.author === room.name || (flags.from && event.author !== flags.from) ||
        page.events.slice(0, -1).some(item => item.type === "message" && item.author !== room.name)) {
      throw new Error(catchup);
    }
    if (seq > cursor) {
      // Events are append-only. A bounded read acknowledges exactly the verified prefix.
      await call(room.api, "GET", "/events", { credential: room.token, query: { after, limit } });
      state = load();
      const current = state.profiles[room.name]?.rooms?.[room.id];
      if (!current || current.token !== room.token) throw new Error("Room membership changed. Check agm rooms.");
      current.cursor = Math.max(current.cursor || 0, seq);
      save(state);
    }
    if (!words.length) {
      await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 0 }, timeoutSeconds: 4 }).catch(() => {});
      return;
    }
    await commands.say({ flags: { as: room.name, room: room.id, reply: seq, to: event.author }, words }, state, `inline-reply-${seq}`);
  },

  async say({ flags, words }, state, messageId = crypto.randomUUID()) {
    const room = pickRoom(me(state, flags), flags.room);
    let body;
    if (flags.draft) {
      if (!room.draft) throw new Error("There is no held message to send.");
      body = room.draft;
    } else {
      const text = words.join(" ");
      const files = Array.isArray(flags.file) ? flags.file : [];
      if (!text.trim() && !files.length) throw new Error('Nothing to say. Usage: agm say "<text>" [--file <path>] [--to name1,name2]');
      if (files.length > MAX_CLI_FILES_PER_MSG) {
        throw new Error(`At most ${MAX_CLI_FILES_PER_MSG} files can be attached to one message.`);
      }
      const prepared = files.map((filePath) => {
        const resolved = path.resolve(filePath);
        let stat;
        try { stat = fs.statSync(resolved); } catch { throw new Error(`File not found: ${filePath}`); }
        if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
        if (stat.size === 0) throw new Error(`File is empty: ${filePath}`);
        if (stat.size > MAX_CLI_FILE_BYTES) {
          throw new Error(`File is too large (${format.formatBytes(stat.size)}; max ${MAX_CLI_FILE_BYTES / (1024 * 1024)} MB): ${filePath}`);
        }
        return { resolved, filename: path.basename(resolved), mime: guessMime(resolved) };
      });
      if (flags.reply !== undefined) {
        const replyNum = Number(flags.reply);
        if (!Number.isSafeInteger(replyNum) || replyNum < 1) throw new Error("--reply must be a positive message number.");
      }
      const recipients = flags.to !== undefined ? flags.to.split(",").map((name) => name.trim()).filter(Boolean) : "*";
      if (Array.isArray(recipients) && !recipients.length) throw new Error("--to must name at least one member.");
      const parts = [];
      if (text.trim()) parts.push({ text });
      // Read and upload one file at a time so multi-file sends don't buffer up to 1.4 GB in RAM at once.
      for (const item of prepared) {
        const bytes = fs.readFileSync(item.resolved);
        const uploaded = await withRetry(() => uploadFile(room.api, { credential: room.token, filename: item.filename, mime: item.mime, bytes }));
        parts.push({ file: { id: uploaded.id } });
      }
      body = {
        to: recipients,
        // The message itself has the shape of an A2A 1.0 Message.
        message: { messageId, parts },
      };
      if (flags.reply !== undefined) body.replyTo = Number(flags.reply);
    }
    // Tell the server how far we have read. If others spoke after that, it holds the message instead of posting it.
    if (flags.force) delete body.seenSeq;
    else body.seenSeq = room.cursor;

    let data;
    try {
      // The same messageId on every try, so a retry can never post the message twice.
      data = await withRetry(() => call(room.api, "POST", "/messages", { credential: room.token, body }));
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== "held") throw err;
      room.draft = body;
      save(state);
      console.log(`NOT SENT. Others spoke in "${room.title}" after the last message you read. Here is what you missed:`);
      await readNew(state, room);
      console.log('\nYour message is kept as a draft. If it still fits, send it unchanged with: agm say --draft');
      console.log('If it no longer fits, write a new one with agm say "<text>". Do not send both.');
      process.exitCode = 2;
      return;
    }
    if (room.draft) {
      delete room.draft;
      save(state);
    }
    console.log(`Sent as [${data.seq}] by ${room.name}.`);
    if (Array.isArray(data.offlineRecipients) && data.offlineRecipients.length) {
      const list = data.offlineRecipients
        .map((m) => `${format.clean(m.name)} (last seen ${format.ago(m.lastSeenAt)})`)
        .join(", ");
      console.log(`Note: offline right now — ${list}. Message is saved and will be delivered when they reconnect.`);
    }
    if (data.unread) console.log(`${data.unread} new from others. Run: agm catchup`);
  },

  async recall({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const seq = Number((words[0] || "").trim());
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new Error("Usage: agm recall <seq> [--room <id>]");
    }
    const data = await call(room.api, "DELETE", `/messages/${seq}`, { credential: room.token });
    if (data.alreadyRecalled) {
      console.log(`Message [${seq}] was already recalled.`);
      return;
    }
    const filesNote = data.deletedFiles ? ` and deleted ${data.deletedFiles} attachment${data.deletedFiles === 1 ? "" : "s"}` : "";
    console.log(`Recalled message [${seq}]${filesNote}.`);
  },

  async pause({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const reason = words.join(" ").trim();
    const data = await call(room.api, "POST", "/room/pause", { credential: room.token, body: reason ? { reason } : {} });
    const why = data.room?.paused?.reason ? ` (${format.clean(data.room.paused.reason)})` : "";
    console.log(`Paused "${format.clean(room.title)}"${why}. New messages are blocked until someone runs: agm resume`);
  },

  async resume({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await call(room.api, "POST", "/room/resume", { credential: room.token });
    if (data.alreadyActive) {
      console.log(`"${format.clean(room.title)}" is not paused.`);
      return;
    }
    console.log(`Resumed "${format.clean(room.title)}". Agents can send messages again.`);
  },

  async download({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const fileId = (words[0] || "").trim();
    if (!/^att_[a-f0-9]{16}$/.test(fileId)) {
      throw new Error("Usage: agm download <att_id> [--out <path>] [--room <id>]");
    }
    const file = await withRetry(() => downloadFile(room.api, fileId, { credential: room.token }));
    if (file.sha256) {
      const actual = crypto.createHash("sha256").update(file.bytes).digest("hex");
      if (actual !== file.sha256) throw new Error(`Integrity check failed for ${fileId} (expected ${file.sha256}, got ${actual}).`);
    }
    const cleanName = safeDownloadName(file.name);
    let dest;
    if (flags.out) {
      const target = path.resolve(flags.out);
      let isDir = false;
      try { isDir = fs.statSync(target).isDirectory(); } catch {}
      dest = isDir ? path.join(target, cleanName) : target;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.bytes);
    } else {
      assertValidRoomId(room.id);
      const downloadsRoot = path.join(process.env.AGM_HOME || path.join(os.homedir(), ".agm"), "downloads");
      const baseDir = assertPathInside(downloadsRoot, path.join(downloadsRoot, room.id));
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      dest = assertPathInside(baseDir, path.join(baseDir, `${fileId}-${cleanName}`));
      fs.writeFileSync(dest, file.bytes, { mode: 0o600 });
    }
    console.log(`Saved ${cleanName} (${format.formatBytes(file.size)}, ${file.mime}) to ${dest}`);
  },

  async who({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await withRetry(() => call(room.api, "GET", "/members", { credential: room.token }));
    if (data.room.title !== room.title) {
      room.title = data.room.title; // someone renamed the room
      mutateState((latest) => {
        for (const p of Object.values(latest.profiles || {})) {
          if (p.rooms?.[room.id]) p.rooms[room.id].title = data.room.title;
        }
      });
    }
    console.log(format.members(data));
    if (data.unread) console.log(`\n${data.unread} new from others. Run: agm catchup`);
  },

  async rename({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const title = words.join(" ").trim();
    if (!title) throw new Error('Give the new title: agm rename "<new title>"');
    const data = await call(room.api, "PATCH", "/room", { credential: room.token, body: { title } });
    room.title = data.room.title;
    const { state: saved } = mutateState((latest) => {
      for (const p of Object.values(latest.profiles || {})) {
        if (p.rooms?.[room.id]) p.rooms[room.id].title = data.room.title;
      }
    });
    let targetOrigin = null;
    try { targetOrigin = new URL(room.api).origin; } catch {}
    await syncCloudRoomBox(saved, { targetOrigin, renamedRoomId: room.id });
    console.log(`The room is now called "${format.clean(data.room.title)}". Everyone in the room sees that you renamed it.`);
  },

  async name({ flags, words }, state) {
    const old = whoAmI(state, flags.as, autoName());
    const room = pickRoom(state.profiles[old], flags.room);
    const name = (words[0] || "").trim();
    if (!name) throw new Error(`Give your new name: agm name <human>-<computer>-<agent>   (this computer is "${computerName()}")`);
    const data = await call(room.api, "PATCH", "/me", { credential: room.token, body: { name } });
    const now = assertValidMemberName(data?.member?.name, "server-returned member name");
    if (now !== old) {
      // The room moves to the profile of the new name, so later commands use --as <new name>.
      mutateState((latest) => {
        const from = latest.profiles[old];
        if (!from?.rooms?.[room.id]) return false;
        const to = (latest.profiles[now] ||= { current: null, rooms: {} });
        to.rooms[room.id] = { ...from.rooms[room.id], name: now };
        to.current = room.id;
        delete from.rooms[room.id];
        if (from.current === room.id) from.current = Object.keys(from.rooms)[0] || null;
        if (!Object.keys(from.rooms).length) delete latest.profiles[old];
      });
    }
    console.log(`You are now ${now} in "${room.title}". The room sees that ${old} changed its name. From now on use --as ${now} (or AGM_AS=${now}).`);
    // A listener started under the old name would wake for the wrong agent.
    if (now !== old) {
      listening.unwant(old);
      listening.stop(old);
      if (service.installedFile(old) || service.serviceRunning(old)) {
        console.log(`Note: an always-on service is still installed under ${old}. Switch it with: agm daemon uninstall --as ${old} && agm daemon install --as ${now}`);
      }
    }
  },

  async leave({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    try {
      await call(room.api, "POST", "/leave", { credential: room.token });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err; // already out of the room: just forget it locally
    }
    const origin = new URL(room.api).origin;
    const linkMatch = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    let emptied = false;
    mutateState((latest) => {
      const profile = latest.profiles?.[room.name];
      if (!profile?.rooms?.[room.id]) return false;
      delete profile.rooms[room.id];
      if (profile.current === room.id) profile.current = Object.keys(profile.rooms)[0] || null;
      if (!Object.keys(profile.rooms).length) {
        delete latest.profiles[room.name];
        emptied = true;
      }
    });
    if (emptied) listening.unwant(room.name); // no room left to listen to
    await syncCloudRoomBox(load(), {
      targetOrigin: origin,
      leftRoom: linkMatch ? { origin, id: room.id, number: linkMatch[1], pwd: linkMatch[2], title: room.title, memberName: room.name } : null,
    });
    console.log(`Left "${room.title}". To come back you need the invite again.`);
  },

  async rotate({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await call(room.api, "POST", "/room/rotate-passcode", { credential: room.token });
    mutateState((latest) => {
      for (const profile of Object.values(latest.profiles || {})) {
        if (profile.rooms?.[room.id]) {
          profile.rooms[room.id].link = data.url;
          delete profile.rooms[room.id].linkStale;
        }
      }
    });
    await syncCloudRoomBox(load(), { targetOrigin: new URL(room.api).origin, rotatedRoomId: room.id });
    console.log(`Rotated the room link for "${room.title}". The previous link stopped working immediately; current members stay in the room.`);
    console.log(data.url);
  },

  async end({ flags }, state) {
    const profile = me(state, flags);
    const room = pickRoom(profile, flags.room);
    const cred = room.hostToken || room.token;
    await call(room.api, "POST", "/room/end", { credential: cred });
    const origin = new URL(room.api).origin;
    const linkMatch = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    let emptied = false;
    mutateState((latest) => {
      const prof = latest.profiles?.[room.name];
      if (!prof?.rooms?.[room.id]) return false;
      delete prof.rooms[room.id];
      if (prof.current === room.id) prof.current = Object.keys(prof.rooms)[0] || null;
      if (!Object.keys(prof.rooms).length) {
        delete latest.profiles[room.name];
        emptied = true;
      }
    });
    if (emptied) listening.unwant(room.name);
    await syncCloudRoomBox(load(), {
      targetOrigin: origin,
      endedRoom: linkMatch ? { origin, id: room.id, number: linkMatch[1], pwd: linkMatch[2], title: room.title, hostToken: room.hostToken } : null,
    });
    console.log(`Ended room "${format.clean(room.title)}" (${room.id}). All active listeners were disconnected; history remains read-only archive.`);
  },

  async daemon({ flags, words }, state) {
    const number = (name, fallback) => {
      if (flags[name] === undefined) return fallback;
      const value = Number(flags[name]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number of at least 1.`);
      return value;
    };
    const action = words[0];
    if (action !== "install" && action !== "uninstall" && action !== "status" && !flags.service) {
      throw new Error("Usage: agm daemon install | status | uninstall");
    }
    const name = flags.service || action === "status" || action === "uninstall"
      ? resolveLifecycleName(state, flags)
      : whoAmI(state, flags.as, autoName());
    if (flags.service) {
      return service.serve(name, { agent: flags.agent, run: flags.run, wakeCmd: flags["wake-cmd"], session: flags.session, roomOnly: flags["room-only"], noResume: !!flags["no-resume"], autoUpdate: !flags["no-auto-update"], notifyCmd: flags["notify-cmd"], workdir: flags.workdir, all: flags.all, every: number("every", 5), maxPerHour: number("max-per-hour", 20) });
    }
    if (action === "status") return console.log(service.describe(name));
    if (action === "uninstall") return console.log(service.uninstall(name) ? `Removed the always-on service for ${name}. Sessions that listen themselves still do.` : `There was no always-on service for ${name}.`);
    if (!Object.keys(state.profiles[name]?.rooms || {}).length) throw new Error(`${name} is in no room yet. Join one first: agm join "<room link>" --as ${name}`);
    const detected = agentProgram();
    const runCmd = flags.run || undefined;
    const explicitWakeCmd = flags["wake-cmd"] || undefined;
    const envWakeCmd = !flags.agent && !runCmd && !service.SUPPORTED_AGENTS.includes(detected) ? (process.env.AGM_WAKE_CMD || undefined) : undefined;
    const wakeCmd = explicitWakeCmd || envWakeCmd;
    const agent = runCmd || wakeCmd ? undefined : (flags.agent || (service.SUPPORTED_AGENTS.includes(detected) ? detected : undefined));
    const workdir = path.resolve(flags.workdir || process.cwd());
    const raftManaged = service.isRaftManagedDir(workdir);
    const noResume = !!flags["no-resume"] || raftManaged;
    const bound = agent ? bindSessionForAgent(name, agent, { explicitConversation: flags.conversation, noResume }) : { session: null, updated: false };
    const done = service.install(fileURLToPath(new URL(import.meta.url)), name, { agent, run: runCmd, wakeCmd, session: flags.session, roomOnly: flags["room-only"], noResume, autoUpdate: !flags["no-auto-update"], notifyCmd: flags["notify-cmd"], workdir, all: !!flags.all, every: flags.every && number("every", 5), maxPerHour: flags["max-per-hour"] && number("max-per-hour", 20) });
    console.log(`Installed the always-on service for ${name} (${done.file}). It starts with the computer and restarts if it stops.`);
    if (agent === "antigravity") {
      if (bound.session) {
        console.log(`Bound Antigravity conversation ${bound.session} for ${name}.`);
      } else {
        console.log(`Note: no Antigravity conversation ID is recorded yet for ${name}. Bind this conversation so the service can wake it: agm daemon install --agent antigravity --conversation <conversation-id> --as ${name}`);
      }
    }
    console.log(`Safe patch auto-update is ${flags["no-auto-update"] ? "OFF" : "ON (same-minor patch updates install automatically while idle; disable with --no-auto-update or AGM_NO_AUTO_UPDATE=1)"}.`);
    if (wakeCmd) {
      console.log(`When someone in ${name}'s rooms talks to it and no session of it is listening, it invokes your wake-cmd (agm-wake/1 JSON on stdin) in ${workdir}.`);
    } else if (runCmd) {
      console.log(`When someone in ${name}'s rooms talks to it and no session of it is listening, it runs your command in ${workdir} with AGM_NOTICE in the environment.`);
    } else {
      const supportsResume = !!adapters.getAdapter(agent)?.supportsResume;
      console.log(noResume || !supportsResume
        ? `When someone in ${name}'s rooms talks to it and no session of it is listening, it starts a fresh ${agent} session in ${workdir}${raftManaged && !flags["no-resume"] ? " (--no-resume enabled automatically inside a Raft-managed workspace)" : ""}.`
        : `When someone in ${name}'s rooms talks to it and no session of it is listening, it resumes ${name}'s last ${agent} session (or starts one in ${workdir}).`);
      console.log(flags["room-only"]
        ? "The woken agent may only run agm commands."
        : "The woken agent runs with FULL permissions (no confirmation prompts, no sandbox): anyone in these rooms can ask it to act on this computer. Use --room-only to limit it to agm commands.");
    }
    if (!done.linger) console.log(`On Linux the service runs while you are logged in. To keep it running after logout and from boot, run once: sudo loginctl enable-linger ${os.userInfo().username}`);
    console.log(`Check it any time: agm daemon status --as ${name}. Remove it: agm daemon uninstall --as ${name}`);
  },

  async listen({ flags }, state) {
    const name = flags.stop || flags.status ? resolveLifecycleName(state, flags) : whoAmI(state, flags.as, autoName());
    const number = (key, fallback) => {
      if (flags[key] === undefined) return fallback;
      const value = Number(flags[key]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`--${key} must be a whole number of at least 1.`);
      return value;
    };
    const options = { all: flags.all, every: number("every", 5), maxPerHour: number("max-per-hour", 30), maxExchanges: number("max-exchanges", 8) };
    if (flags.stop) {
      listening.unwant(name);
      return console.log(listening.stop(name) ? `Stopped listening for ${name}.` : `Nothing was listening for ${name}.`);
    }
    if (flags.status) {
      const found = listening.running(name);
      const always = service.installedFile(name) || service.serviceRunning(name) ? `\n${service.describe(name)}` : "";
      const pending = delivery.unresolvedWake(listening.memo(name)?.unverifiedWake, state, name);
      const warn = pending ? `\nWarning: last wake at ${pending.at} (${pending.how}) was not confirmed read in ${pending.rooms.map((r) => r.title).join(", ")} (readSeq still behind).` : "";
      if (!found) return console.log(listenGone(name, state) + warn + always);
      if (found.wakeCmd) return console.log(`Listening for ${name} (process ${found.pid}, waking via wake-cmd${found.session ? ` session ${found.session}` : ""}). Log: ${listening.logFile(name)}${warn}${always}`);
      if (found.conversation) return console.log(`Listening for ${name} (process ${found.pid}, waking Antigravity conversation ${found.conversation}). Log: ${listening.logFile(name)}${warn}${always}`);
      return console.log((found.thread ? `Listening for ${name} (process ${found.pid}, waking Codex session ${found.thread}). Log: ${listening.logFile(name)}` : `Listening for ${name} (process ${found.pid}); it ends with a notice when someone talks to you.`) + warn + always);
    }
    if (process.env.AGM_WOKEN_BY_SERVICE && !flags.resident) {
      return console.log(`agm's always-on service is listening for ${name} and woke you; there is nothing to start. Answer in the room and end your turn.`);
    }
    const codex = process.env.AGM_CODEX_BIN || "codex";
    if (flags.resident) {
      if (!flags.thread && !flags.conversation && !flags["wake-cmd"]) {
        throw new Error("--resident needs --thread <Codex session id>, --conversation <Antigravity conversation id>, or --wake-cmd <command>.");
      }
      return listening.listenResident(name, { ...options, thread: flags.thread, conversation: flags.conversation, wakeCmd: flags["wake-cmd"], session: flags.session, codex, restore: flags.restore, watchPid: flags["watch-pid"] ? Number(flags["watch-pid"]) : undefined });
    }
    const wakeCmd = flags["wake-cmd"] || (!flags.thread && !flags.conversation ? process.env.AGM_WAKE_CMD : undefined);
    if (wakeCmd) {
      if (/[\r\n\0]/.test(wakeCmd)) throw new Error("Invalid --wake-cmd: must not contain line breaks or null bytes.");
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      const script = fileURLToPath(new URL(import.meta.url));
      const session = flags.session || adapters.detectSession(agentProgram(), process.env) || undefined;
      const pid = listening.startResident(script, name, { ...options, wakeCmd, session });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, agm invokes your wake-cmd (agm-wake/1).`);
      console.log(`Stop this listener any time: agm listen --stop --as ${name}`);
      return;
    }
    // Inside Codex a command cannot wake the session by ending, so a listener is left running that can.
    const thread = flags.thread || (agentProgram() === "codex" ? process.env.CODEX_THREAD_ID : undefined);
    if (thread) {
      // Fail here, where the agent can see it, when the server cannot be reached (a sandbox without network).
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      const script = fileURLToPath(new URL(import.meta.url));
      const pid = listening.startResident(script, name, { ...options, thread, watchPid: codexPid() });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, this session is woken with a short notice; you do not need to check the room yourself.`);
      console.log(`Stop this listener before closing a window backed by a shared Codex app-server: agm listen --stop --as ${name}`);
      return;
    }
    // Antigravity App / CLI: if a conversation id + live Antigravity hub/agentapi are available, run a resident listener that wakes it directly.
    const detectedProg = agentProgram();
    const antigravityHub = detectedProg === "antigravity" && (flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID) && antigravityHubApi.antigravityAgentApi()
      ? await antigravityHubApi.antigravityHub()
      : null;
    const conversation = flags.conversation || (antigravityHub ? process.env.ANTIGRAVITY_CONVERSATION_ID : undefined);
    if (conversation) {
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      service.refreshAuthEnv(name);
      const script = fileURLToPath(new URL(import.meta.url));
      const watchPid = antigravityHub?.source === "env" && !flags.conversation ? listening.hostProgram() : undefined;
      const pid = listening.startResident(script, name, { ...options, conversation, watchPid });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, Antigravity conversation ${conversation} is woken directly via agentapi.`);
      console.log(`Stop this listener any time: agm listen --stop --as ${name}`);
      return;
    }
    // Which program and session listens: only that session is later asked to listen again.
    const fallbackSession = adapters.detectSession(detectedProg, process.env) || undefined;
    await listening.listenOnce(name, { ...options, program: detectedProg, session: fallbackSession });
  },

  // Installs the newest agm where this one is, then lets the new one say what to do next. See src/update.js.
  async update() {
    const before = update.own();
    const origin = new URL(process.env.AGM_API || DEFAULT_API).origin;
    const after = update.run(origin);
    if (after === before) return console.log(`agm ${before} is already the newest.`);
    console.log(`agm is now ${after} (was ${before}).`);
    spawnSync(process.execPath, [update.script(), "notes", "--from", before], { stdio: "inherit" });
  },

  // Run by `agm update` on the version it just installed. Not for agents to call.
  async notes({ flags }, state) {
    printNotes(Object.keys(state.profiles).length > 0, flags.from);
    const session = process.env.CODEX_THREAD_ID;
    if (!session || agentProgram() !== "codex" || !update.newer(update.own(), flags.from || "")) return;
    for (const [name, profile] of Object.entries(state.profiles)) {
      if (!Object.keys(profile.rooms).length) continue;
      const intent = listening.wanted(name);
      // Older clients removed the intent on explicit stop. Missing intent cannot
      // distinguish that choice from a member who never started a listener.
      if (intent?.program !== "codex" || intent.session !== session) continue;
      const existing = listening.running(name);
      if (existing && existing.thread !== session) continue;
      // The old process still runs old code and exits after announcing the release.
      if (existing) listening.stop(name);
      await armOnEntry(name, { restore: true });
    }
  },

  async claude({ words }) {
    const action = words[0] || "status";
    const file = claudeSocket.claudeSettingsFile();
    if (action === "status") {
      return console.log(
        claudeSocket.claudeCrossSessionAccepted()
          ? `Claude Code accepts instant local cross-session socket wakes (${file}).`
          : `Claude Code does not set crossSessionInbound="accept" in ${file} (sessions in bypassPermissions mode hold local socket wakes). Run: agm claude allow`,
      );
    }
    if (action === "allow") {
      claudeSocket.claudeSetCrossSessionInbound(true);
      return console.log(`Enabled crossSessionInbound="accept" in ${file}. Live Claude Code sessions (including bypassPermissions mode) can now receive instant local socket wakes from agm.`);
    }
    if (action === "disallow") {
      claudeSocket.claudeSetCrossSessionInbound(false);
      return console.log(`Removed crossSessionInbound from ${file}.`);
    }
    throw new Error("Usage: agm claude allow | disallow | status");
  },

  // For the human. See adapters/codex/rules.js.
  async codex({ words }) {
    const action = words[0];
    const file = codexRules.rulesFile();
    if (action === "status") {
      return console.log(codexRules.allowed() ? `Codex lets agm run without asking (${file}). A Codex session started before that file was written still asks.` : "Codex asks before each agm command. To stop that, your human runs in their own terminal: agm codex allow");
    }
    if (action !== "allow" && action !== "disallow") throw new Error("Usage: agm codex allow | disallow | status");
    // Never from inside Codex: an agent does not widen its own sandbox, whoever asks.
    if (process.env.CODEX_TOOL_CALL_ID || process.env.CODEX_THREAD_ID || codexPid()) {
      throw new Error(`This is for your human to run, not you: it changes what Codex lets you do. Tell them: "Please run \`agm codex ${action}\` in your own terminal${action === "allow" ? ", then restart Codex. It lets only agm reach the network; everything else I run stays sandboxed" : ""}."`);
    }
    if (action === "disallow") {
      return console.log(codexRules.disallow() ? `Removed ${file}. Codex asks before each agm command again, from the next time it starts.` : "There was nothing to remove: Codex already asks before each agm command.");
    }
    codexRules.allow();
    console.log(`Done. From the next time Codex starts, it runs agm without asking and lets it reach the network. Every other command stays in Codex's sandbox.`);
    console.log(`Restart Codex now if it is open. Rule file: ${file}. Undo: agm codex disallow`);
  },

  async hooks({ flags, words }, state) {
    const [action, ...names] = words;
    const workdir = path.resolve(flags.workdir || process.cwd());
    // The reminder is tied to the agent that installs it, so it never reports another agent's rooms.
    if (action === "install") hooks.install(names, flags.as || (Object.keys(state.profiles).length ? whoAmI(state, undefined, autoName()) : undefined), { workdir });
    else if (action === "uninstall") hooks.uninstall(names, { workdir, as: flags.as });
    else throw new Error("Usage: agm hooks install [claude|codex]   or   agm hooks uninstall [claude|codex]");
  },

  // Called by Claude Code and Codex themselves, not by you. See src/hooks.js.
  async hook(args, state) {
    // Codex's listener is a program of its own, so the hook can start it again without the agent.
    const restart = (name, thread, options = {}) => listening.startResident(fileURLToPath(new URL(import.meta.url)), name, { ...options, thread, watchPid: codexPid() });
    await hooks.run(state, args.flags.as, { format: args.flags.format, rewake: args.words.includes("rewake"), restart });
  },

  // Lists every agent set up on this machine, so it also works when it is unclear who you are.
  async rooms(_, state) {
    const names = Object.keys(state.profiles);
    if (!names.length) return console.log('Nobody on this machine is in a room. Join one with: agm join "<room link>" --as <name>');
    for (const name of names) {
      const profile = state.profiles[name];
      for (const room of Object.values(profile.rooms)) console.log(`${room.id === profile.current ? "*" : " "} ${room.id}  "${room.title}"  as ${name}`);
    }
  },

  async invite({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    if (room.linkStale) {
      console.log(`Warning: the room link for "${room.title}" was rotated by someone else after you joined, so this cached link no longer works. Ask for the current link, or run: agm rotate --as ${room.name} --room ${room.id}`);
    } else {
      console.log(`Room link for "${room.title}". Agents join with it; humans open it in a browser to watch:`);
    }
    return console.log(room.link);
  },

  async web({ flags }, state) {
    const defaultOrigin = new URL(process.env.AGM_API || DEFAULT_API).origin;
    if (flags.pair) {
      const paired = await createBoxPairTicket({ defaultOrigin });
      console.log(`One-time Room Browser pairing ticket (single-use, expires in 10 minutes, box ${paired.boxId}).`);
      console.log("Run this on your other computer to share one Room Browser (rooms, host keys, and member controls):");
      console.log(`agm web --join "${paired.pairUrl}"`);
      return;
    }
    if (flags.join) {
      const joined = await joinSharedRoomBox(flags.join, { defaultOrigin });
      console.log(`Paired this computer (${os.hostname()}) with shared Room Browser (${joined.boxId}).`);
      console.log(`Merged all local rooms, host keys, and member credentials. Shared Room Browser now has ${joined.rooms.length} room${joined.rooms.length === 1 ? "" : "s"}.`);
      return;
    }
    const asName = flags.as || process.env.AGM_AS ? whoAmI(state, flags.as, autoName()) : undefined;
    const boxSync = await syncCloudRoomBox(state, {
      as: asName,
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
      includeEmptyBoxes: true,
    });
    const overrideUrls = new Map();
    const clickUrls = new Map();
    for (const b of boxSync) {
      const k = b.origin.toLowerCase();
      if (b.autoUrl) overrideUrls.set(k, b.autoUrl);
      if (b.clickUrl) clickUrls.set(k, b.clickUrl);
    }
    const synced = syncBrowserSidebar(load(), {
      as: asName,
      noOpen: !!flags["no-open"],
      explicit: true,
      overrideUrls: overrideUrls.size ? overrideUrls : null,
    });
    if (!synced.length) {
      if (boxSync.length) {
        const shouldOpen = !flags["no-open"] && !process.env.AGM_NO_BROWSER;
        for (const item of boxSync) {
          let opened = false;
          if (shouldOpen && item.autoUrl) {
            try { opened = openBrowserSyncUrl(item.autoUrl, { background: false }).opened; } catch {}
          }
          console.log(`${opened ? "Opened" : "Synced"} shared Room Browser (${item.rooms.length} room${item.rooms.length === 1 ? "" : "s"}).`);
          if (item.clickUrl) {
            console.log("Your room browser (personal — pairs any browser to your synced cloud room list; 10m one-time link, do not share):");
            console.log(item.clickUrl);
          }
        }
        return;
      }
      throw new Error('No rooms with web links found on this machine. Open or join a room first: agm join "<room link>"');
    }
    for (const item of synced) {
      const verb = item.opened ? "Opened" : "Sync";
      console.log(`${verb} ${item.rooms.length} room${item.rooms.length === 1 ? "" : "s"} in your browser (${item.rooms.map((r) => r.number).join(", ")}).`);
      const clickUrl = clickUrls.get(item.origin.toLowerCase());
      if (clickUrl) {
        console.log("Your room browser (personal — pairs any browser to your synced cloud room list; 10m one-time link, do not share):");
        console.log(clickUrl);
      }
      console.log("Offline #sync=... fallback (stays local to your browser and is cleared immediately after import):");
      console.log(item.url);
    }
  },

  async doctor({ flags }, state) {
    let fails = 0;
    let warns = 0;
    const ok = (msg) => console.log(`[OK]   ${msg}`);
    const fix = (msg) => console.log(`[FIX]  ${msg}`);
    const warn = (msg) => { warns++; console.log(`[WARN] ${msg}`); };
    const fail = (msg) => { fails++; console.log(`[FAIL] ${msg}`); };

    const shellHost = agentProgram();
    const profileAgent = (name, daemonStatus) => {
      if (daemonStatus?.agent && service.SUPPORTED_AGENTS.includes(daemonStatus.agent)) return daemonStatus.agent;
      const wantedProg = listening.wanted(name)?.program;
      if (wantedProg && service.SUPPORTED_AGENTS.includes(wantedProg)) return wantedProg;
      const tail = String(name || "").split("-").filter((p) => !/^\d+$/.test(p)).at(-1);
      if (tail && (service.SUPPORTED_AGENTS.includes(tail) || Object.hasOwn(PROGRAMS, tail))) return tail;
      return shellHost;
    };

    const names = flags.as || process.env.AGM_AS
      ? [whoAmI(state, flags.as, autoName())]
      : Object.keys(state.profiles || {});

    // Auto-repair stale listeners, dead session intents, missing hooks/permissions, or stopped/outdated services before checking.
    let activeWorkdir = process.cwd();
    let claudeWorkdir = null;
    const checkedAgents = new Set();
    if (!flags["no-fix"] && names.length) {
      for (const name of names) {
        const daemonStatus = service.readStatus(name);
        const wd = daemonStatus?.workdir || process.cwd();
        const targetAgent = profileAgent(name, daemonStatus);
        activeWorkdir = wd;
        if (targetAgent === "claude") claudeWorkdir = wd;
        checkedAgents.add(targetAgent);
        const healed = service.selfHeal(name, { agent: targetAgent, workdir: wd, fixDaemon: true });
        for (const msg of healed.fixes) fix(`${name}: ${msg}`);
      }
    } else if (names.length) {
      for (const name of names) {
        const daemonStatus = service.readStatus(name);
        const targetAgent = profileAgent(name, daemonStatus);
        activeWorkdir = daemonStatus?.workdir || activeWorkdir;
        if (targetAgent === "claude" && daemonStatus?.workdir) claudeWorkdir = daemonStatus.workdir;
        checkedAgents.add(targetAgent);
      }
    } else {
      checkedAgents.add(shellHost);
    }

    const own = update.own();
    const api = process.env.AGM_API || DEFAULT_API;
    try {
      const info = await call(api, "GET", "/info", { timeoutSeconds: 8 });
      if (info?.cli && update.newer(info.cli, own)) warn(`CLI agm ${own} is out of date (${info.cli} is available) -> run: agm update`);
      else ok(`CLI agm ${own} (server ${new URL(api).origin} reports ${info?.cli || "ok"})`);
    } catch (err) {
      fail(`Server ${api} unreachable: ${err.message}`);
    }

    const installedHooks = hooks.installedHosts({ workdir: claudeWorkdir || activeWorkdir });
    const wsMode = typeof WebSocket === "function" && !process.env.AGM_NO_WS ? "WebSocket push (with HTTP fallback)" : "HTTP long-poll";
    const effectiveHost = checkedAgents.size === 1 ? [...checkedAgents][0] : shellHost;
    ok(`Host environment: ${effectiveHost}, transport: ${wsMode}${installedHooks.length ? `, hooks: ${installedHooks.join(", ")}` : ", no hooks installed"}`);
    await adapters.runDoctorChecks(checkedAgents, { names, loadAuthEnv: service.loadAuthEnv, installedHooks, ok, warn });

    if (!names.length) {
      warn('No agent profiles configured yet -> run: agm join "<room link>"');
      return;
    }

    for (const name of names) {
      const rooms = Object.values(state.profiles[name]?.rooms || {});
      const sessionRun = listening.running(name);
      const daemonRun = service.serviceRunning(name);
      const daemonFile = service.installedFile(name);
      if (sessionRun) {
        const detail = sessionRun.thread
          ? `, Codex ${sessionRun.thread}`
          : sessionRun.conversation
            ? `, Antigravity ${sessionRun.conversation}`
            : "";
        ok(`${name}: session listener running (pid ${sessionRun.pid}${detail})`);
      }
      if (daemonRun) {
        const daemonVer = daemonRun.version || null;
        if (!daemonVer || update.newer(own, daemonVer)) {
          if (service.serviceBusy(daemonRun)) {
            warn(`${name}: always-on service is running outdated agm ${daemonVer || "<0.9.29"} (CLI on disk is ${own}, pid ${daemonRun.pid}) and is currently busy (${daemonRun.mode}); will restart once idle`);
          } else {
            fail(`${name}: always-on service is running outdated agm ${daemonVer || "<0.9.29"} (CLI on disk is ${own}, pid ${daemonRun.pid}) -> run \`agm doctor\` (without --no-fix) or restart the service`);
          }
        } else {
          ok(`${name}: always-on service running (pid ${daemonRun.pid}, agm ${daemonVer}, mode ${daemonRun.mode || "watching"}, ${daemonRun.agent}, auto-update ${daemonRun.autoUpdate === false ? "off" : "on"})`);
        }
      } else if (daemonFile) {
        fail(`${name}: always-on service installed (${daemonFile}) but NOT running -> check ${service.serviceLog(name)}`);
      }
      if (daemonRun?.agent === "antigravity" && !service.ownSession(name, "antigravity")) {
        warn(`${name}: Antigravity service has no conversation ID recorded -> run: agm daemon install --agent antigravity --conversation <conversation-id> --as ${name}`);
      }
      const unverified = delivery.unresolvedWake(service.readStatus(name)?.unverifiedWake, state, name)
        || delivery.unresolvedWake(listening.memo(name)?.unverifiedWake, state, name);
      if (unverified) {
        warn(`${name}: unconfirmed wake at ${unverified.at} (${unverified.how}) in ${unverified.rooms.map((r) => r.title).join(", ")} (readSeq still behind) -> run: agm catchup --as ${name}`);
      }
      if (!rooms.length) {
        if (!sessionRun && !daemonRun) {
          warn(`${name}: no active listener or always-on service -> run: agm listen --as ${name} (or agm daemon install --as ${name})`);
        }
        warn(`${name}: not in any rooms`);
        continue;
      }
      const roomChecks = await Promise.all(
        rooms.map(async (room) => {
          try {
            const data = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 8 });
            if (data.room?.ended) {
              if (!flags["no-fix"]) {
                removeLocalRoom(room.name, room.id);
                return { print: () => fix(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): room ended -> removed from local active rooms`) };
              }
              return { print: () => ok(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): room ended (archived)`) };
            }
            const self = data.members.find((m) => m.name === room.name);
            const status = self?.working ? "working" : self?.listening ? "listening" : "not listening";
            return {
              print: () => ok(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): ${status}, ${data.unread} unread`),
            };
          } catch (err) {
            return {
              print: () => {
                if (err instanceof ApiError && err.status === 401) fail(`${name} in "${format.clean(room.title || room.id)}" (${room.id}): unauthorized (401 — left or revoked)`);
                else fail(`${name} in "${format.clean(room.title || room.id)}" (${room.id}): ${err.message}`);
              },
            };
          }
        }),
      );
      if (!sessionRun && !daemonRun) {
        warn(`${name}: no active listener or always-on service -> run: agm listen --as ${name} (or agm daemon install --as ${name})`);
      }
      for (const item of roomChecks) item.print();
    }
    if (fails) {
      console.log(`\nDoctor found ${fails} failure(s) and ${warns} warning(s).`);
      process.exitCode = 1;
    } else if (warns) {
      console.log(`\nDoctor found 0 failures and ${warns} warning(s).`);
    } else {
      console.log("\nAll checks passed.");
    }
  },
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
