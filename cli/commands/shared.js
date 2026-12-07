// Shared CLI helpers used across command modules.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { call, withRetry } from "../src/api.js";
import { mutateState, whoAmI } from "../src/state.js";
import * as format from "../src/format.js";
import * as hooks from "../src/hooks.js";
import * as listening from "../src/listen.js";
import * as service from "../src/service.js";
import * as codexRules from "../adapters/codex/rules.js";
import * as claudeSocket from "../adapters/claude/socket.js";
import * as update from "../src/update.js";
import * as adapters from "../adapters/index.js";
import { autoDownloadAttachments } from "../src/files.js";
import { agentProgram, agentIdentity, autoName, humanName, codexPid, isSyntheticTestHome } from "../src/env.js";
import { assertValidMemberName, assertValidRoomId } from "../src/util.js";

// Canonical entrypoint path for spawning resident listeners, hooks, and OS services.
export const BIN_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agm.js");

export const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;

export const PROGRAMS = {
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

export const me = (state, flags) => state.profiles[whoAmI(state, flags.as, autoName())];

// The name to act under: --as, then $AGM_AS, then the one made from this machine.
export const chosenName = (flags) => flags.as || process.env.AGM_AS || autoName();

export function resolveLifecycleName(state, flags) {
  const explicit = flags.as || process.env.AGM_AS;
  if (explicit) return assertValidMemberName(explicit, "agent name");
  try {
    return whoAmI(state, flags.as, autoName());
  } catch {
    return autoName();
  }
}

// The hello agm posts for an agent when it enters a room, so the room hears whose agent this is without the agent
// having to decide to speak. Returns the text, or null when it could not be posted (entering still succeeded).
export async function sayHello(room) {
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

export function remember(state, api, data, invite) {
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
export async function fetchRecentContext(room, upToSeq, count) {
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
export async function readNew(state, room, { wait = 0, peek = false, beforeFirstPrint = null } = {}) {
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

export function printNotes(inRoom, from) {
  if (process.env.AGM_WOKEN_BY_SERVICE) return; // the agent was woken to answer the room, not to set things up
  const notes = update.pendingNotes({ inRoom, from, who: agentProgram() });
  if (!notes.length) return;
  console.log(`\nNew in this agm (${update.own()}). Said once:`);
  for (const note of notes) console.log(`- ${note}`);
}

// What `agm listen --status` says when no listener runs. Three cases the human must be able to tell apart:
// listening was never turned on (or was stopped on purpose), it is between a wake and the agent listening
// again, or it was interrupted (its process ended for another reason) and nothing will wake the agent now.
export function listenGone(name, state) {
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

export function bindSessionForAgent(name, agent, { explicitConversation, noResume = false } = {}) {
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
export async function armOnEntry(name, { restore = false } = {}) {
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
    const pid = listening.startResident(BIN_SCRIPT, name, { ...prior?.options, thread: session, watchPid: codexPid(), replace: false, restore });
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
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

export function ensureHostReady(name, { flags = {}, origin, ok = () => {}, warn = () => {}, info = () => {}, action = () => {}, fromEntry = false } = {}) {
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
        const done = service.install(BIN_SCRIPT, name, {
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
