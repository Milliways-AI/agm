// agm daemon install: an always-on service that wakes this agent whenever someone in its rooms talks to it,
// for as long as the computer is on.
//
// Listening used to hang on a session (a background task, a hook, a Codex window). Sessions close, crash, hit
// time limits and do not survive a restart, so listening kept lapsing. Here the waiting hangs on the computer
// instead: the system (systemd on Linux, launchd on a Mac) starts this program at boot and again whenever it
// stops. A session is only where a wake goes:
//   - a session that listens itself (the Claude wake hook, the Codex listener) is left to do so: the service
//     steps aside, so a message never wakes two copies of the agent;
//   - otherwise the service resumes the agent's own last session (`claude -p --resume`, `codex exec resume`)
//     in that session's folder, so the agent that answers remembers what it was doing;
//   - with no session to resume, it starts a new one in the folder chosen at install.
// By default the woken agent may do what it can do when its human is there (Haitao's decision 2026-12-04:
// foundation first, safety later). --room-only limits it to agm commands.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call, DEFAULT_API } from "./api.js";
import { load } from "./state.js";
import * as listening from "./listen.js";
import * as harnesses from "./harnesses.js";
import * as hooks from "./hooks.js";
import * as codexRules from "./codex.js";
import * as update from "./update.js";
import { roomBoxFingerprint, syncCloudRoomBox } from "./browser.js";
import { alive, assertValidMemberName, stateDir as dir, safeName as safe, sleep } from "./util.js";

const statusFile = (name) => path.join(dir(), `service-${safe(name)}.json`);
const envFile = (name) => path.join(dir(), `service-${safe(name)}.env.json`);
export const serviceLog = (name) => path.join(dir(), `service-${safe(name)}.log`);
const log = (text) => console.log(`${new Date().toISOString()} ${text}`);
// A session that was just woken is answering and will listen again when its turn ends. Leave it this long
// while its host process is alive and it has not finished catching up.
const BUSY_MS = 15 * 60 * 1000;
const CAUGHT_UP_GRACE_MS = 30 * 1000;
const RUN_LIMIT_MS = 30 * 60 * 1000;

export function readStatus(name) {
  try {
    return JSON.parse(fs.readFileSync(statusFile(name), "utf8"));
  } catch {
    return null;
  }
}
function writeStatus(name, update) {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const next = { ...readStatus(name), ...update };
  const tmp = `${statusFile(name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statusFile(name));
}
// The service process for this name, if it is running.
export function serviceRunning(name) {
  const found = readStatus(name);
  return found && Number.isInteger(found.pid) && alive(found.pid) ? found : null;
}

// True while the daemon is mid-wake or mid-self-update, so external callers (like `agm doctor`)
// must not restart it and kill an active woken agent session.
export function serviceBusy(status) {
  return status?.mode === "waking" || status?.mode === "updating";
}

// ---- where the agent's own session lives ----

function firstCwd(file, pick) {
  // Session files can be large; the folder is near the start.
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    for (const line of text.split("\n")) {
      try {
        const cwd = pick(JSON.parse(line));
        if (typeof cwd === "string" && cwd) return cwd;
      } catch {
        // a partial last line
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

function findClaude(session) {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  let projects = [];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const project of projects) {
    const file = path.join(root, project, `${session}.jsonl`);
    if (fs.existsSync(file)) return firstCwd(file, (entry) => entry.cwd);
  }
  return null;
}

function findCodex(session) {
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  const walk = (folder, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 4) {
        const found = walk(full, depth + 1);
        if (found) return found;
      } else if (entry.isFile() && entry.name.endsWith(`${session}.jsonl`)) {
        return firstCwd(full, (line) => line.payload?.cwd || line.cwd);
      }
    }
    return null;
  };
  return walk(root, 0);
}

// The session this agent last listened from, when it belongs to the agent program the service runs and can
// still be found on this computer: { session, cwd }.
export function isRaftManagedDir(cwd) {
  return /[\\/]\.slock[\\/]agents[\\/]/i.test(String(cwd || ""));
}

export function ownSession(name, agent) {
  const intent = listening.wanted(name);
  if (!intent?.session || intent.program !== agent || !/^[A-Za-z0-9-]{8,80}$/.test(intent.session)) return null;
  if (agent === "antigravity") return { session: intent.session, cwd: null };
  const cwd = agent === "claude" ? findClaude(intent.session) : agent === "codex" ? findCodex(intent.session) : null;
  if (!cwd || !fs.existsSync(cwd) || isRaftManagedDir(cwd)) return null;
  return { session: intent.session, cwd };
}

export const SUPPORTED_AGENTS = ["claude", "codex", "gemini", "opencode", "antigravity"];

// What to run for one wake: { command, args, cwd, how }.
export function wakeCommand({ agent, run, roomOnly, workdir, stateDir }, own) {
  if (run) return { command: run, args: [], shell: true, cwd: workdir, how: "command" };
  const cwd = own?.cwd || workdir;
  if (agent === "claude") {
    const power = roomOnly ? ["--allowedTools", "Bash(agm:*)"] : ["--dangerously-skip-permissions"];
    const resume = own ? ["--resume", own.session] : [];
    // `--` ends variadic options like --allowedTools so the prompt is never swallowed as another tool name.
    return { command: process.env.AGM_CLAUDE_BIN || "claude", agent: "claude", args: ["-p", ...resume, ...power, "--"], notice: "last", cwd, how: own ? `resume ${own.session}` : "new session" };
  }
  if (agent === "codex") {
    const power = roomOnly
      ? ["-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true", "-c", `sandbox_workspace_write.writable_roots=[${JSON.stringify(stateDir)}]`]
      : ["--dangerously-bypass-approvals-and-sandbox"];
    const args = own ? ["exec", "resume", "--skip-git-repo-check", ...power, own.session] : ["exec", "--skip-git-repo-check", ...power, "-C", cwd];
    return { command: process.env.AGM_CODEX_BIN || "codex", agent: "codex", args, notice: "last", cwd, how: own ? `resume ${own.session}` : "new session" };
  }
  if (agent === "gemini") {
    const power = roomOnly ? [] : ["--yolo"];
    return { command: process.env.AGM_GEMINI_BIN || "gemini", agent: "gemini", args: [...power, "-p"], notice: "last", cwd, how: "new session" };
  }
  if (agent === "opencode") {
    return { command: process.env.AGM_OPENCODE_BIN || "opencode", agent: "opencode", args: ["run"], notice: "last", cwd, how: "new session" };
  }
  if (agent === "antigravity") {
    return { agent: "antigravity", direct: true, session: own?.session || null, cwd, how: own ? `antigravity ${own.session}` : "antigravity" };
  }
  throw new Error(`Say which agent the service wakes: --agent ${SUPPORTED_AGENTS.join("|")} (or --run '<command>').`);
}

export function quoteWinShellArg(arg) {
  const s = String(arg);
  if (s && /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

function runOnce(spec, notice, env, logStream) {
  return new Promise((resolve) => {
    const useStdin = platformName() === "win32" && spec.notice === "last";
    let args;
    if (useStdin) {
      if (spec.agent === "claude") args = spec.args.at(-1) === "--" ? spec.args.slice(0, -1) : [...spec.args];
      else if (spec.agent === "codex") args = [...spec.args, "-"];
      else if (spec.agent === "gemini") args = spec.args.at(-1) === "-p" ? [...spec.args.slice(0, -1), "-p", ""] : [...spec.args];
      else args = [...spec.args];
    } else {
      args = spec.notice === "last" ? [...spec.args, notice] : spec.args;
    }
    // On Windows, npm installs claude/codex as .cmd shims, which require shell: true to spawn.
    const useWinShell = !spec.shell && process.platform === "win32";
    const command = useWinShell ? quoteWinShellArg(spec.command) : spec.command;
    const spawnArgs = useWinShell ? args.map(quoteWinShellArg) : args;
    const child = spawn(command, spawnArgs, {
      shell: !!spec.shell || useWinShell,
      cwd: spec.cwd,
      windowsHide: true,
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...process.env, ...env, AGM_NOTICE: notice },
    });
    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(notice);
    }
    const keep = (chunk) => logStream?.(chunk.toString());
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGTERM"), RUN_LIMIT_MS);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve(code ?? (signal ? 128 : 1));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      keep(`could not start ${spec.command}: ${err.message}\n`);
      resolve(-1);
    });
  });
}

// Is a session of this agent listening, or busy answering a wake it will listen again after?
export function sessionHasIt(name) {
  if (listening.running(name)) return true;
  const intent = listening.wanted(name);
  const end = listening.lastEnd(name);
  if (end?.why !== "woke" || !intent) return false;
  const elapsed = Date.now() - Date.parse(end.at);
  if (!(elapsed < BUSY_MS)) return false;
  // If the host process that owned the session already exited, take over immediately instead of waiting 15m.
  if (Number.isInteger(intent.hostPid) && !listening.alive(intent.hostPid)) return false;
  // Once the agent has already read everything it was woken for, wait at most 30s for it to re-arm.
  const rooms = load().profiles?.[name]?.rooms || {};
  const memo = listening.memo(name);
  const toldEntries = Object.entries(memo.told || {}).filter(([id]) => rooms[id]);
  const caughtUp = toldEntries.length > 0 && toldEntries.every(([id, seq]) => (rooms[id].cursor || 0) >= seq);
  if (caughtUp && elapsed >= CAUGHT_UP_GRACE_MS) return false;
  return true;
}

function runNotify(notifyCmd, workdir, env) {
  if (!notifyCmd) return;
  try {
    const child = spawn(notifyCmd, {
      shell: true,
      cwd: workdir,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, ...env },
    });
    const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 10000);
    timer.unref?.();
    child.on("exit", () => clearTimeout(timer));
    child.on("error", () => clearTimeout(timer));
    child.unref?.();
  } catch {
    // best effort: notification failure must never disrupt watching
  }
}

// Self-check and auto-repair for always-on daemons and `agm doctor`:
// cleans stale listener PIDs / dead session intents, ensures Claude/Codex permissions & wake hooks,
// detects newer agm on disk, and optionally restarts a stopped OS service.
export function selfHeal(name, { agent, workdir, log = () => {}, fixDaemon = false } = {}) {
  const fixes = [];
  const deferred = [];
  let needsRestart = false;
  const note = (msg) => {
    fixes.push(msg);
    log(`[self-heal] ${msg}`);
  };
  const defer = (msg) => {
    deferred.push(msg);
    log(`[self-heal] ${msg}`);
  };
  const effectiveWorkdir = workdir || readStatus(name)?.workdir || null;

  // 1) Stale listener PID file (process already exited)
  try {
    if (listening.cleanStalePid(name)) {
      note(`Removed stale listener pid file for ${name}.`);
    }
  } catch {}

  // 2) Stale listener session intent (host pid exited or recorded session no longer exists)
  try {
    const activeListener = listening.running(name);
    const intent = listening.wanted(name);
    if (!activeListener && intent) {
      const deadHost = Number.isInteger(intent.hostPid) && !listening.alive(intent.hostPid);
      const deadSession =
        !isRaftManagedDir(effectiveWorkdir) &&
        (intent.program === "claude" || intent.program === "codex") &&
        !!intent.session &&
        !ownSession(name, intent.program);
      if (deadHost || deadSession) {
        listening.unwant(name);
        const why = deadHost
          ? `host pid ${intent.hostPid} exited`
          : `${intent.program} session ${intent.session} no longer exists`;
        note(`Cleared stale listener session intent for ${name} (${why}).`);
      }
    }
  } catch {}

  // 2b) Orphaned listener & service state files for deleted/unknown profiles in AGM_HOME
  try {
    const activeProfiles = new Set(Object.keys(load().profiles || {}).map(safe));
    const stateDir = dir();
    const removedOrphans = [];
    for (const entry of fs.readdirSync(stateDir)) {
      const m = /^(listen|service)-(.+?)\.(env\.json|json|on|pid|starting|log|cmd|gen)$/.exec(entry);
      if (!m) continue;
      const safeProfile = m[2];
      // Do not treat `service-<profile.env>.json` as `.env.json` for a non-existent `<profile>`.
      if (m[3] === "env.json" && activeProfiles.has(`${safeProfile}.env`)) continue;
      if (activeProfiles.has(safeProfile)) continue;
      if (listening.running(safeProfile)) continue;
      if (serviceRunning(safeProfile) || installedFile(safeProfile)) continue;
      try {
        fs.rmSync(path.join(stateDir, entry), { force: true });
        removedOrphans.push(entry);
      } catch {}
    }
    if (removedOrphans.length) {
      note(`Removed ${removedOrphans.length} orphaned state file(s) for removed profile(s): ${removedOrphans.join(", ")}.`);
    }
  } catch {}

  // 3) Clear stale unverifiedWake once readSeq has caught up
  try {
    const st = readStatus(name);
    if (st?.unverifiedWake && !harnesses.unresolvedWake(st.unverifiedWake, load(), name)) {
      writeStatus(name, { unverifiedWake: null });
      note(`Cleared resolved unverifiedWake alert for ${name}.`);
    }
  } catch {}

  // 4) Auto-enable full permissions (Claude socket wakes + Codex network rule)
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const codexDir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const hasClaude = agent === "claude" || fs.existsSync(claudeDir);
  const hasCodex = agent === "codex" || fs.existsSync(codexDir);

  if (hasClaude && !harnesses.claudeCrossSessionAccepted()) {
    try {
      harnesses.claudeSetCrossSessionInbound(true);
      note('Enabled Claude instant local socket wakes (crossSessionInbound="accept").');
    } catch {}
  }
  if (hasCodex && fs.existsSync(codexDir) && !codexRules.allowed()) {
    try {
      codexRules.allow();
      note("Enabled Codex network rule for agm (agm codex allow).");
    } catch {}
  }

  // 5) Auto-install missing wake hooks (scoped to this daemon's own agent program & workdir so multi-agent hosts never pollute global ~/.claude/settings.json)
  try {
    const installed = hooks.installedHosts({ workdir: effectiveWorkdir, as: name });
    if (agent === "claude" && hooks.claudeSupportsRewake()) {
      if (effectiveWorkdir && path.resolve(effectiveWorkdir) !== path.resolve(os.homedir())) {
        if (hooks.cleanGlobalHooksFor("claude", name)) {
          note(`Moved Claude wake hooks for ${name} out of global ~/.claude/settings.json into ${path.join(effectiveWorkdir, ".claude", "settings.json")}.`);
        }
      }
      if (!installed.includes("claude")) {
        hooks.install(["claude"], name, { workdir: effectiveWorkdir });
        note(`Installed missing Claude wake hooks for ${name} in ${hooks.settingsFile("claude", { workdir: effectiveWorkdir })}.`);
      }
    }
    if (agent === "codex" && fs.existsSync(codexDir) && !installed.includes("codex")) {
      hooks.install(["codex"], name, { workdir: effectiveWorkdir });
      note(`Installed missing Codex wake hooks for ${name}.`);
    }
  } catch {}

  // 6) Disk binary newer than currently running process
  try {
    const onDisk = update.own();
    if (onDisk && update.newer(onDisk, update.BOOT_VERSION)) {
      needsRestart = true;
      note(`Disk agm ${onDisk} is newer than running ${update.BOOT_VERSION}; restarting service.`);
    }
  } catch {}

  // 7) Stopped OR outdated installed OS service (used by `agm doctor`)
  // Never restart a daemon that is actively handling a wake (`waking`) or self-updating (`updating`),
  // because systemctl/launchctl restart kills the entire process group / active agent session.
  if (fixDaemon && installedFile(name)) {
    const running = serviceRunning(name);
    let onDisk = null;
    try { onDisk = update.own(); } catch {}
    const isOutdated = !!(running && onDisk && (!running.version || update.newer(onDisk, running.version)));
    if (isOutdated && serviceBusy(running)) {
      defer(`Always-on service for ${name} is running outdated agm ${running.version || "<0.9.29"} (disk is ${onDisk}) while busy (${running.mode}); skipping restart until idle.`);
    } else if ((!running || isOutdated) && !dry()) {
      const plat = platformName();
      let restarted = false;
      if (plat === "linux") {
        const done = sh("systemctl", ["--user", "restart", unitName(name)]);
        restarted = done.status === 0;
      } else if (plat === "darwin") {
        const done = sh("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${label(name)}`]);
        restarted = done.status === 0;
      } else if (plat === "win32") {
        if (running) {
          try { process.kill(running.pid, "SIGTERM"); } catch {}
        }
        const done = sh("wscript.exe", [winVbsFile(name)]);
        restarted = done.status === 0;
      }
      if (restarted) {
        // Give the restarted daemon a brief moment to write its fresh PID and version so an immediate
        // post-heal `agm doctor` check observes the updated status instead of racing process startup.
        const waitBuf = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          const fresh = serviceRunning(name);
          const ready = fresh && (!onDisk || (fresh.version && !update.newer(onDisk, fresh.version)));
          if (ready) break;
          Atomics.wait(waitBuf, 0, 0, 100);
        }
        if (isOutdated) {
          note(`Restarted outdated always-on service for ${name} (was running ${running.version || "<0.9.29"}, disk is ${onDisk}).`);
        } else {
          note(`Restarted stopped always-on service (${plat === "darwin" ? label(name) : unitName(name)}).`);
        }
      }
    }
  }

  return { fixes, deferred, needsRestart };
}

// The service itself. Runs until the system stops it.
export async function serve(name, { agent, run, roomOnly = false, noResume = false, autoUpdate = true, notifyCmd, workdir, all = false, every = 5, maxPerHour = 20, maxExchanges = 8 }) {
  workdir ||= os.homedir();
  const stateDir = dir();
  const autoUpdateEnabled = autoUpdate && process.env.AGM_NO_AUTO_UPDATE !== "1";
  const autoUpdateFailed = new Map(); // version -> timestamp of last failed attempt
  const AUTO_UPDATE_BACKOFF_MS = 30 * 60 * 1000;
  const SELF_HEAL_INTERVAL_MS = 10 * 60 * 1000;
  wakeCommand({ agent, run, roomOnly, workdir, stateDir }, null); // fail early on a bad --agent
  writeStatus(name, { pid: process.pid, version: update.BOOT_VERSION, since: new Date().toISOString(), agent: run ? "command" : agent, roomOnly, noResume, autoUpdate: autoUpdateEnabled, ...(notifyCmd ? { notifyCmd } : {}), workdir });
  const quit = () => {
    writeStatus(name, { pid: null, stopped: new Date().toISOString() });
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, quit);
  // Behind a proxy agm runs itself again as a child (see agm.js); end with the process the system watches.
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && quit(), 3000).unref();
  log(`agm service for ${name}: waking ${run ? "a command" : agent}${roomOnly ? " (room only)" : " with full permissions"}${noResume ? " (fresh sessions)" : ""} (auto-update: ${autoUpdateEnabled ? "on" : "off"}) when someone talks to it.`);

  let lastHealAt = 0;
  const runPeriodicSelfHeal = () => {
    const now = Date.now();
    if (now - lastHealAt < SELF_HEAL_INTERVAL_MS) return;
    lastHealAt = now;
    const healed = selfHeal(name, { agent, workdir, log });
    if (healed.needsRestart) quit();
  };
  runPeriodicSelfHeal();
  // Whole-machine RoomBox sync: pushes all agent profiles on this computer (backfills legacy hostTokens + memberTokens)
  // on startup and whenever any local profile adds/leaves/renames/rotates a room.
  if (!process.env.AGM_SERVICE_DRYRUN) {
    let lastBoxSig = "";
    let boxSyncInFlight = false;
    const syncMachineBox = () => {
      if (boxSyncInFlight) return;
      let cur;
      try { cur = load(); } catch { return; }
      const sig = roomBoxFingerprint(cur);
      if (!sig || sig === lastBoxSig) return;
      boxSyncInFlight = true;
      syncCloudRoomBox(cur)
        .then((results) => {
          if (Array.isArray(results) && results.length > 0) {
            try { lastBoxSig = roomBoxFingerprint(load()); } catch { lastBoxSig = sig; }
          }
        })
        .catch(() => {})
        .finally(() => { boxSyncInFlight = false; });
    };
    syncMachineBox();
    setInterval(syncMachineBox, 5000).unref();
  }

  let stepped = null;
  let failures = 0;
  for (;;) {
    runPeriodicSelfHeal();
    if (!Object.keys(load().profiles?.[name]?.rooms || {}).length) {
      if (stepped !== "no-room") log(`${name} is in no room. Waiting for it to join one.`);
      stepped = "no-room";
      await sleep(5000);
      continue;
    }
    if (sessionHasIt(name)) {
      if (stepped !== "session") log("A session of this agent is listening (or answering). Leaving the wake to it.");
      stepped = "session";
      writeStatus(name, { mode: "session" });
      await sleep(5000);
      continue;
    }
    if (stepped !== "watching") log("No session is listening. Watching the rooms.");
    stepped = "watching";
    writeStatus(name, { mode: "watching" });

    const hits = await listening.nextWake(name, {
      all,
      every,
      maxPerHour,
      maxExchanges,
      log,
      outstanding: new Map(),
      yieldTo: () => sessionHasIt(name),
      canRetryUpdate: (ver) => {
        const prevFail = autoUpdateFailed.get(ver);
        return prevFail ? Date.now() - prevFail >= AUTO_UPDATE_BACKOFF_MS : false;
      },
    });
    if (!hits || hits.yielded) continue;

    // Safe idle self-update: apply same-minor patch releases directly via npm without waking the LLM agent.
    if (hits.update) {
      const target = hits.update;
      const runningVer = update.BOOT_VERSION;
      let onDisk;
      try { onDisk = update.own(); } catch { onDisk = null; }
      if (onDisk && !update.newer(target, onDisk)) {
        if (update.newer(onDisk, runningVer)) {
          log(`agm on disk is already ${onDisk} (running ${runningVer}); restarting service to load the new version.`);
          writeStatus(name, { mode: "watching", lastAutoUpdate: { at: new Date().toISOString(), from: runningVer, to: onDisk } });
          quit();
        }
        continue;
      }
      // Always download updates from the trusted AGM_API / DEFAULT_API origin, never a third-party room server.
      const origin = new URL(process.env.AGM_API || DEFAULT_API).origin;
      const canSelfUpdate = autoUpdateEnabled && onDisk && update.autoUpdateAllowed(onDisk, target) && !!update.plan(origin);
      if (canSelfUpdate) {
        const prevFail = autoUpdateFailed.get(target) || 0;
        if (Date.now() - prevFail < AUTO_UPDATE_BACKOFF_MS) {
          log(`Auto-update to ${target} is in backoff after a recent failure; skipping for now.`);
          continue;
        }
        writeStatus(name, { mode: "updating" });
        log(`Auto-updating agm ${onDisk} -> ${target} (same-minor patch release, idle daemon)...`);
        const locked = await update.withUpdateLock(async () => {
          const freshDisk = update.own();
          if (!update.newer(target, freshDisk)) return { alreadyUpdated: true, before: runningVer, after: freshDisk };
          return update.runQuiet(origin);
        });
        if (!locked.acquired) {
          log("Another agm service on this machine is updating right now; waiting 15s and checking again.");
          await sleep(15000);
          let afterWait;
          try { afterWait = update.own(); } catch { afterWait = null; }
          if (afterWait && update.newer(afterWait, runningVer)) {
            log(`agm was updated to ${afterWait} by sibling service (running ${runningVer}); restarting.`);
            writeStatus(name, { mode: "watching", lastAutoUpdate: { at: new Date().toISOString(), from: runningVer, to: afterWait } });
            quit();
          }
          // Allow next check if sibling failed
          const prev = listening.memo(name);
          listening.commit(name, { ...prev, updateTold: undefined });
          continue;
        }
        const res = locked.value;
        if (res?.alreadyUpdated || (res?.ok && update.newer(res.after, runningVer))) {
          const toVer = res.after;
          log(`Auto-updated agm ${runningVer} -> ${toVer}; restarting service so the new version runs.`);
          writeStatus(name, { mode: "watching", lastAutoUpdate: { at: new Date().toISOString(), from: runningVer, to: toVer } });
          quit();
        }
        autoUpdateFailed.set(target, Date.now());
        log(`Auto-update to ${target} failed (${res?.error || "unknown"}). Will retry after 30m. Continuing to watch rooms.`);
        writeStatus(name, { mode: "watching", lastAutoUpdateError: { at: new Date().toISOString(), target, error: res?.error || "unknown" } });
        continue;
      }
      log(`agm ${target} is out (running ${runningVer}, disk ${onDisk || "unknown"}); ${!autoUpdateEnabled ? "auto-update is disabled" : !update.sameMinor(onDisk || "", target) ? "minor/major version jump requires manual agm update" : "not an npm install"}. Run \`agm update\` when ready.`);
      continue;
    }

    // Antigravity wakes only via its recorded conversation ID (there is no fresh-CLI fallback),
    // so never discard its recorded conversation after a transient failure or noResume flag.
    const own = run
      ? null
      : agent === "antigravity"
        ? ownSession(name, agent)
        : (noResume || failures > 0 ? null : ownSession(name, agent));
    const spec = wakeCommand({ agent, run, roomOnly, workdir, stateDir }, own);
    const text = listening.notice(name, hits, { again: false, inline: false, away: run ? undefined : roomOnly ? "room" : "full" });
    const rooms = hits.map((hit) => hit.room);
    log(`Waking for ${hits.length} room(s) (${spec.how}, in ${spec.cwd}).`);
    writeStatus(name, { mode: "waking", lastWake: { at: new Date().toISOString(), how: spec.how } });

    // Signal yellow "working" lamp immediately on every wake path (both blocking CLI and live-session handoffs).
    // For async live-session handoffs we use source "agent" (auto-cleared when the agent runs agm say/reply/done/wait);
    // for blocking CLI runs we use source "daemon" (renewed every 30s and explicitly cleared in finally).
    const report = (seconds, source = "daemon") => Promise.all(rooms.map((room) => call(room.api, "POST", "/activity", { credential: room.token, body: { source, seconds }, timeoutSeconds: 4 }).catch(() => {})));
    const targets = hits.map((hit) => ({ room: hit.room, targetSeq: hit.events.at(-1).seq }));
    let code;
    let tail = "";
    let deliveryHow = spec.how;
    let verified = false;
    let unconfirmed = [];
    {
      // 1) Antigravity App / CLI: deliver directly to the conversation via local agentapi, then confirm readSeq moved.
      if (!run && agent === "antigravity") {
        if (!own?.session) {
          log("No Antigravity conversation recorded for this agent; cannot deliver wake.");
          code = 1;
        } else {
          const res = await harnesses.antigravitySend(own.session, text, { env: loadAuthEnv(name) });
          if (res.ok) {
            deliveryHow = `antigravity ${own.session}`;
            log(`Delivered wake to Antigravity conversation ${own.session}; verifying readSeq.`);
            const check = await harnesses.verifyDelivery(name, targets);
            verified = check.verified;
            unconfirmed = check.unconfirmed;
            if (verified) {
              await report(60, "agent");
            } else {
              log(`Warning: Antigravity wake was not confirmed read (${unconfirmed.map((u) => u.title).join(", ")}).`);
            }
            code = 0;
          } else {
            log(`Could not wake Antigravity conversation ${own.session}: ${res.error || "unknown error"}.`);
            code = 1;
          }
        }
      }
      // 2) Claude Code: if the target session is ALREADY live with a Unix inbox socket (and not held by bypassPermissions),
      // inject the content-free wake notice straight into the live session and confirm readSeq advances.
      // If unconfirmed after the window, automatically fall back to CLI resume so messages are never silently dropped.
      if (code === undefined && !run && agent === "claude" && !noResume && own?.session) {
        const inbox = harnesses.claudeLiveInbox(own.session);
        if (inbox && !inbox.held) {
          const res = await harnesses.claudeSocketSend(inbox, text);
          if (res.ok) {
            log(`Injected wake into live Claude session ${own.session} via Unix socket (pid ${inbox.pid}); verifying readSeq.`);
            const check = await harnesses.verifyDelivery(name, targets);
            if (check.verified) {
              await report(60, "agent");
              deliveryHow = `claude-socket ${own.session}`;
              verified = true;
              code = 0;
            } else {
              log(`Claude socket wake was not confirmed read within window (${check.unconfirmed.map((u) => u.title).join(", ")}); falling back to CLI resume.`);
              deliveryHow = `claude-socket->${spec.how}`;
            }
          }
        } else if (inbox?.held) {
          log(`Live Claude session ${own.session} is in bypassPermissions without crossSessionInbound="accept"; falling back to CLI resume.`);
        }
      }
      // 3) Codex: probe ~/.codex/thread-writer-locks/<id>.lock before spawning `codex exec resume`.
      // If another Codex process currently holds this thread open, queue safely and confirm readSeq advances.
      // If unconfirmed and the window has since closed, automatically fall back to CLI resume.
      if (code === undefined && !run && agent === "codex" && !noResume && own?.session) {
        if (harnesses.codexThreadOpen(own.session) === true) {
          const codexBin = process.env.AGM_CODEX_BIN || "codex";
          let queuedVia = null;
          if (process.platform === "win32" && /[\r\n]/.test(text)) {
            const rpc = await harnesses.codexQueueAdd(own.session, text, undefined, { codexBin });
            if (rpc.ok) queuedVia = "codex-rpc";
          }
          if (!queuedVia) {
            const winShell = process.platform === "win32";
            const rawArgs = ["queue", "--thread", own.session, "--message", winShell ? text.replace(/[\r\n]+/g, " ") : text];
            const q = spawnSync(
              winShell ? quoteWinShellArg(codexBin) : codexBin,
              winShell ? rawArgs.map(quoteWinShellArg) : rawArgs,
              { encoding: "utf8", timeout: 30000, windowsHide: true, shell: winShell },
            );
            if (q.status === 0) {
              queuedVia = "codex-queue";
            } else {
              const rpc = await harnesses.codexQueueAdd(own.session, text, undefined, { codexBin });
              if (rpc.ok) queuedVia = "codex-rpc";
              else {
                log(`Codex thread ${own.session} is open in another process and queueing failed (${rpc.error || "unknown"}); skipping resume to avoid write collision.`);
                code = 1;
              }
            }
          }
          if (queuedVia) {
            log(`Codex thread ${own.session} is open in another process; queued wake safely (${queuedVia}), verifying readSeq.`);
            const check = await harnesses.verifyDelivery(name, targets);
            if (check.verified) {
              await report(60, "agent");
              deliveryHow = `${queuedVia} ${own.session}`;
              verified = true;
              code = 0;
            } else if (harnesses.codexThreadOpen(own.session) === false) {
              log(`Codex thread ${own.session} closed before reading queued wake; falling back to CLI resume.`);
              deliveryHow = `${queuedVia}->${spec.how}`;
            } else {
              deliveryHow = `${queuedVia} ${own.session}`;
              verified = false;
              unconfirmed = check.unconfirmed;
              log(`Warning: Codex thread ${own.session} is still open but did not confirm reading wake (${unconfirmed.map((u) => u.title).join(", ")}); skipping CLI resume to avoid write collision.`);
              code = 0;
            }
          }
        }
      }
      if (code === undefined) {
        await report(60);
        const timer = setInterval(() => report(60), 30000);
        try {
          const auth = Object.fromEntries(Object.entries(loadAuthEnv(name)).filter(([key]) => !process.env[key]));
          code = await runOnce(spec, text, {
            ...auth,
            AGM_AS: name,
            AGM_WOKEN_BY_SERVICE: run ? "command" : roomOnly ? "room" : "full",
            ...(own ? {} : { AGM_FRESH_SESSION: "1" }),
          }, (chunk) => {
            process.stdout.write(chunk);
            tail = (tail + chunk).slice(-800);
          });
        } finally {
          clearInterval(timer);
          await report(0);
        }
        if (code === 0) {
          if (targets.length) {
            const check = await harnesses.verifyDelivery(name, targets, { timeoutMs: 0 });
            verified = check.verified;
            unconfirmed = check.unconfirmed;
            if (!verified) {
              log(`Warning: agent exited 0 without advancing readSeq in ${unconfirmed.map((u) => u.title).join(", ")}.`);
            }
          } else {
            verified = true;
          }
        } else {
          verified = false;
        }
      }
    }
    const nowIso = new Date().toISOString();
    const isVerified = code === 0 && verified;
    const outcome = code !== 0 ? "failed" : isVerified ? "confirmed read" : "unconfirmed";
    log(`The agent finished (exit code ${code}, ${outcome}).`);
    const unverifiedWake = code === 0 && !isVerified && unconfirmed.length
      ? { at: nowIso, how: deliveryHow, rooms: unconfirmed }
      : null;
    writeStatus(name, {
      mode: "watching",
      lastWake: { at: nowIso, how: deliveryHow, code, verified: isVerified },
      unverifiedWake,
    });
    if (code === 0) {
      failures = 0;
      // Told only once the agent has had the notice: a failed run is tried again.
      if (hits.memo) listening.commit(name, hits.memo);
      if (hits.update) {
        log("Restarting so the updated agm runs.");
        quit();
      }
      if (notifyCmd) {
        runNotify(notifyCmd, workdir, {
          AGM_AS: name,
          AGM_WAKE_ROOMS: rooms.map((r) => r.id).join(","),
          AGM_WAKE_EXIT: String(code),
          AGM_WAKE_HOW: deliveryHow,
          AGM_WAKE_VERIFIED: verified ? "1" : "0",
          AGM_WAKE_SUMMARY: tail.trim().slice(-500),
        });
      }
    } else {
      failures++;
      const prev = listening.memo(name);
      if (hits.update) listening.commit(name, { ...prev, updateTold: undefined });
      else if (hits.memo) listening.commit(name, { ...prev, wakes: hits.memo.wakes });
      const baseRetryMs = Math.max(50, Number(process.env.AGM_RETRY_MS) || 60000);
      await sleep(Math.min(15 * 60 * 1000, baseRetryMs * 2 ** (failures - 1)));
    }
  }
}

// ---- installing it with the system ----

const platformName = () => process.env.AGM_SERVICE_PLATFORM || process.platform;
const label = (name) => `ai.milliways.agm.${safe(name)}`;
const unitName = (name) => `agm-${safe(name)}.service`;
const unitFile = (name) => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user", unitName(name));
const plistFile = (name) => path.join(os.homedir(), "Library", "LaunchAgents", `${label(name)}.plist`);
const winStartupDir = () => path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
const winVbsFile = (name) => path.join(winStartupDir(), `agm-${safe(name)}.vbs`);
const winCmdFile = (name) => path.join(dir(), `service-${safe(name)}.cmd`);
const winGenFile = (name) => path.join(dir(), `service-${safe(name)}.gen`);
const dry = () => !!process.env.AGM_SERVICE_DRYRUN;

// Only what the service needs to find the agent program and reach the server. No keys or tokens are copied into
// the system service file; agent auth variables (when present in the shell) live separately in ~/.agm (0600).
const AUTH_ENV = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "DEEPSEEK_API_KEY",
  "QWEN_API_KEY",
  "GROK_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
];
function serviceEnv() {
  const keep = ["PATH", "HOME", "LANG", "NODE_EXTRA_CA_CERTS", "AGM_HOME", "AGM_API", "AGM_NO_WS", "CLAUDE_CONFIG_DIR", "AGM_CLAUDE_HOME", "CODEX_HOME", "ANTIGRAVITY_APP_DATA_DIR", "AGM_ANTIGRAVITY_HOME", "AGM_ANTIGRAVITY_AGENTAPI", "AGM_DELIVERY_TIMEOUT_MS", "AGM_DELIVERY_POLL_MS", "AGM_DELIVERY_WORKING_EXTEND_MS", "AGM_NO_AUTO_UPDATE", "AGM_UPDATE_SOURCE", "AGM_NPM_BIN", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "ALL_PROXY", "all_proxy", "AGM_CLAUDE_BIN", "AGM_CODEX_BIN", "AGM_GEMINI_BIN", "AGM_OPENCODE_BIN"];
  return Object.fromEntries(keep.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
}
function saveAuthEnv(name) {
  const found = Object.fromEntries(AUTH_ENV.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  if (process.env.ANTIGRAVITY_LS_ADDRESS && !found.ANTIGRAVITY_CSRF_TOKEN) {
    found.ANTIGRAVITY_CSRF_TOKEN = "";
  }
  if (!Object.keys(found).length) return fs.rmSync(envFile(name), { force: true });
  const tmp = `${envFile(name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(found) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, envFile(name));
}
export function loadAuthEnv(name) {
  try {
    const parsed = JSON.parse(fs.readFileSync(envFile(name), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
export function refreshAuthEnv(name) {
  if (!installedFile(name)) return false;
  const fresh = Object.fromEntries(AUTH_ENV.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  if (process.env.ANTIGRAVITY_LS_ADDRESS && !fresh.ANTIGRAVITY_CSRF_TOKEN) {
    fresh.ANTIGRAVITY_CSRF_TOKEN = "";
  }
  if (!Object.keys(fresh).length) return false;
  const merged = { ...loadAuthEnv(name), ...fresh };
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const tmp = `${envFile(name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, envFile(name));
  return true;
}

function sh(command, args) {
  if (dry()) return { status: 0, stdout: "", stderr: "" };
  // From ssh or a service, the user's systemd can only be reached once told where its runtime folder is.
  const env = { ...process.env };
  const runtime = `/run/user/${process.getuid?.()}`;
  if (command === "systemctl" && !env.XDG_RUNTIME_DIR && fs.existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime;
  return spawnSync(command, args, { encoding: "utf8", timeout: 20000, env });
}

function assertSingleLine(text, label = "value") {
  const s = String(text ?? "");
  if (/[\r\n\0]/.test(s)) {
    throw new Error(`Invalid ${label}: must not contain line breaks or null bytes.`);
  }
  return s;
}

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quoteUnit = (arg) => {
  const s = assertSingleLine(arg, "systemd unit argument");
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(s)) return s;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, () => "$$")}"`;
};
const escapeCmd = (text) => assertSingleLine(text, "Windows command argument").replace(/%/g, "%%").replace(/"/g, '""');
const quoteCmd = (arg) => `"${escapeCmd(arg)}"`;
const escapeVbs = (text) => assertSingleLine(text, "Windows launcher argument").replace(/"/g, '""');

export function install(script, name, { agent, run, roomOnly, noResume, autoUpdate = true, notifyCmd, workdir, all = false, every, maxPerHour }) {
  assertValidMemberName(name, "agent name for service");
  if (!run && !SUPPORTED_AGENTS.includes(agent)) {
    throw new Error(`Say which agent the service wakes: agm daemon install --agent ${SUPPORTED_AGENTS.join("|")} (or --run '<command>').`);
  }
  workdir = assertSingleLine(path.resolve(workdir || process.cwd()), "workdir");
  if (run) assertSingleLine(run, "--run command");
  if (notifyCmd) assertSingleLine(notifyCmd, "--notify-cmd command");
  const args = [process.execPath, script, "daemon", "--service", "--as", name, ...(run ? ["--run", run] : ["--agent", agent]), "--workdir", workdir];
  if (roomOnly) args.push("--room-only");
  if (noResume) args.push("--no-resume");
  if (autoUpdate === false) args.push("--no-auto-update");
  if (all) args.push("--all");
  if (notifyCmd) args.push("--notify-cmd", notifyCmd);
  if (every) args.push("--every", String(every));
  if (maxPerHour) args.push("--max-per-hour", String(maxPerHour));
  const env = Object.fromEntries(
    Object.entries(serviceEnv()).filter(([k, v]) => !/[\r\n\0]/.test(k) && !/[\r\n\0]/.test(String(v))),
  );
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  saveAuthEnv(name);
  const logPath = assertSingleLine(serviceLog(name), "service log path");
  const plat = platformName();
  if (plat === "linux") {
    const file = unitFile(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      "[Unit]",
      `Description=Agent DM: wake ${name} when someone in its rooms talks to it`,
      "After=network-online.target",
      "Wants=network-online.target",
      "",
      "[Service]",
      `ExecStart=${args.map(quoteUnit).join(" ")}`,
      ...Object.entries(env).map(([key, value]) => `Environment=${quoteUnit(`${key}=${value}`)}`),
      `WorkingDirectory=${quoteUnit(workdir)}`,
      "Restart=always",
      "RestartSec=10",
      `StandardOutput=append:${logPath}`,
      `StandardError=append:${logPath}`,
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"), { mode: 0o600 });
    for (const step of [["daemon-reload"], ["enable", unitName(name)], ["restart", unitName(name)]]) {
      const done = sh("systemctl", ["--user", ...step]);
      if (done.status !== 0) throw new Error(`systemctl --user ${step.join(" ")} failed: ${(done.stderr || done.error?.message || "").trim()}. The unit file is at ${file}.`);
    }
    const linger = sh("loginctl", ["show-user", os.userInfo().username, "-p", "Linger"]);
    return { file, linger: dry() || /Linger=yes/.test(linger.stdout || "") };
  }
  if (plat === "darwin") {
    const file = plistFile(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const strings = (list) => list.map((item) => `    <string>${xml(item)}</string>`).join("\n");
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label(name))}</string>
  <key>ProgramArguments</key>
  <array>
${strings(args)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>WorkingDirectory</key><string>${xml(workdir)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`, { mode: 0o600 });
    const domain = `gui/${process.getuid()}`;
    sh("launchctl", ["bootout", `${domain}/${label(name)}`]);
    const done = sh("launchctl", ["bootstrap", domain, file]);
    if (done.status !== 0) throw new Error(`launchctl bootstrap failed: ${(done.stderr || "").trim()}. The file is at ${file}.`);
    return { file, linger: true };
  }
  if (plat === "win32") {
    const vbs = winVbsFile(name);
    const cmd = winCmdFile(name);
    const genFile = winGenFile(name);
    const gen = `${Date.now()}-${process.pid}`;
    fs.mkdirSync(path.dirname(vbs), { recursive: true });
    fs.writeFileSync(genFile, `${gen}\n`, { mode: 0o600 });
    const envLines = Object.entries(env).map(([key, value]) => `set "${key}=${escapeCmd(value)}"`);
    fs.writeFileSync(cmd, [
      "@echo off",
      "setlocal",
      `cd /d ${quoteCmd(workdir)}`,
      ...envLines,
      ":loop",
      `if not exist ${quoteCmd(cmd)} exit /b 0`,
      "set \"AGM_GEN=\"",
      `set /p AGM_GEN=<${quoteCmd(genFile)} 2>nul`,
      `if not "%AGM_GEN%"=="${gen}" exit /b 0`,
      `${args.map(quoteCmd).join(" ")} >> ${quoteCmd(logPath)} 2>&1`,
      `if not exist ${quoteCmd(cmd)} exit /b 0`,
      "set \"AGM_GEN=\"",
      `set /p AGM_GEN=<${quoteCmd(genFile)} 2>nul`,
      `if not "%AGM_GEN%"=="${gen}" exit /b 0`,
      "ping -n 11 127.0.0.1 >nul",
      "goto loop",
      "",
    ].join("\r\n"), { mode: 0o600 });
    fs.writeFileSync(vbs, [
      'Set sh = CreateObject("WScript.Shell")',
      `sh.Run """" & "${escapeVbs(cmd)}" & """", 0, False`,
      "",
    ].join("\r\n"), { mode: 0o600 });
    const existing = serviceRunning(name);
    if (existing && !dry()) {
      try {
        process.kill(existing.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    const done = sh("wscript.exe", [vbs]);
    if (done.status !== 0) throw new Error(`wscript.exe failed: ${(done.stderr || done.error?.message || "").trim()}. The launcher is at ${vbs}.`);
    return { file: vbs, cmdFile: cmd, linger: true };
  }
  throw new Error("agm daemon install works on Linux (systemd), macOS (launchd), and Windows (Startup).");
}

export function uninstall(name) {
  let removed = false;
  const plat = platformName();
  if (plat === "linux") {
    const file = unitFile(name);
    if (fs.existsSync(file)) {
      sh("systemctl", ["--user", "disable", "--now", unitName(name)]);
      fs.rmSync(file, { force: true });
      sh("systemctl", ["--user", "daemon-reload"]);
      removed = true;
    }
  } else if (plat === "darwin") {
    const file = plistFile(name);
    if (fs.existsSync(file)) {
      sh("launchctl", ["bootout", `gui/${process.getuid()}/${label(name)}`]);
      fs.rmSync(file, { force: true });
      removed = true;
    }
  } else if (plat === "win32") {
    for (const file of [winVbsFile(name), winCmdFile(name), winGenFile(name)]) {
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed = true;
      }
    }
  }
  fs.rmSync(envFile(name), { force: true });
  const found = serviceRunning(name);
  if (found && !dry()) {
    try {
      process.kill(found.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  return removed || !!found;
}

export function installedFile(name) {
  const plat = platformName();
  const file = plat === "darwin" ? plistFile(name) : plat === "linux" ? unitFile(name) : plat === "win32" ? winVbsFile(name) : null;
  return file && fs.existsSync(file) ? file : null;
}

// One paragraph for `agm daemon status` and `agm listen --status`.
export function describe(name) {
  const file = installedFile(name);
  const found = serviceRunning(name);
  if (!file && !found) return `No always-on service for ${name}. To be woken whenever this computer is on: agm daemon install --agent claude (or codex) --as ${name}`;
  if (!found) return `The always-on service for ${name} is installed (${file}) but not running. The system restarts it within seconds; if this stays, see ${serviceLog(name)}.`;
  const last = found.lastWake ? ` Last wake ${found.lastWake.at} (${found.lastWake.how}${found.lastWake.code === undefined ? ", running" : `, exit ${found.lastWake.code}${found.lastWake.code === 0 && found.lastWake.verified === false ? ", unconfirmed" : ""}`}).` : "";
  const pending = harnesses.unresolvedWake(found.unverifiedWake, load(), name);
  const warn = pending ? ` Warning: wake at ${pending.at} (${pending.how}) was not confirmed read in ${pending.rooms.map((r) => r.title).join(", ")} (readSeq still behind).` : "";
  const mode = found.mode === "session" ? "a session of the agent is listening, so the service is leaving wakes to it" : found.mode === "waking" ? "it is waking the agent now" : found.mode === "updating" ? "it is auto-updating agm" : "it is watching the rooms and will wake the agent";
  const autoNote = found.autoUpdate === false ? ", auto-update off" : ", auto-update on";
  return `Always-on service for ${name} is running (process ${found.pid}, since ${found.since}): ${mode}. It wakes ${found.agent}${found.roomOnly ? " limited to agm commands" : " with full permissions"}${found.noResume ? ", always starting fresh sessions" : ""}${autoNote}.${last}${warn} Log: ${serviceLog(name)}`;
}
