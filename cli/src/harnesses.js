// Native harness integrations for zero-latency, conflict-free waking across Claude Code, Codex, and Antigravity App.
// All helpers use only Node.js built-ins and gracefully degrade when a harness interface is absent.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { call } from "./api.js";
import { load } from "./state.js";
import { alive } from "./util.js";
import { BOOT_VERSION } from "./update.js";

function readJsonLimited(filePath, maxBytes = 256 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// ============================================================================
// 1. Claude Code live Unix socket inbox (~/.claude/sessions/<pid>.json)
// ============================================================================

export function claudeHome() {
  return process.env.AGM_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export function claudeSettingsFile() {
  return path.join(claudeHome(), "settings.json");
}

export function claudeCrossSessionAccepted() {
  const settings = readJsonLimited(claudeSettingsFile(), 512 * 1024);
  return settings?.crossSessionInbound === "accept";
}

export function claudeSetCrossSessionInbound(accept) {
  const file = claudeSettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let settings = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (raw) {
      settings = JSON.parse(raw);
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        throw new Error(`${file} does not contain a JSON object.`);
      }
    }
  }
  if (accept) settings.crossSessionInbound = "accept";
  else delete settings.crossSessionInbound;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function claudeProjectSlug(cwd) {
  return String(cwd || "").replace(/[^A-Za-z0-9]/g, "-");
}

function findClaudeTranscript(sessionId, cwd) {
  const projects = path.join(claudeHome(), "projects");
  if (cwd) {
    const direct = path.join(projects, claudeProjectSlug(cwd), `${sessionId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(projects);
  } catch {
    return null;
  }
  let best = null;
  for (const dirName of entries) {
    const p = path.join(projects, dirName, `${sessionId}.jsonl`);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs };
    } catch {}
  }
  return best?.path || null;
}

// Checks whether the session's most recent permissionMode in its transcript is bypassPermissions.
// Claude Code holds cross-session socket frames when bypassPermissions is active unless crossSessionInbound is "accept".
export function claudeSessionBypassPermissions(sessionId, cwd) {
  const file = findClaudeTranscript(sessionId, cwd);
  if (!file) return false;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 128 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf8");
    const matches = [...text.matchAll(/"permissionMode"\s*:\s*"([^"]+)"/g)];
    if (!matches.length) return false;
    return matches.at(-1)[1] === "bypassPermissions";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readClaudePeerToken(sessionsDir, pid, socketPath) {
  const hash = crypto.createHash("sha256").update(socketPath).digest("hex");
  const keyFile = readJsonLimited(path.join(sessionsDir, `${pid}.${hash}.key`), 64 * 1024);
  const token = keyFile?.peerToken;
  if (typeof token === "string" && token.length >= 16 && token.length <= 128 && /^[0-9a-f]+$/i.test(token)) {
    return token;
  }
  return null;
}

// Returns live Claude Code Unix socket inbox metadata for `sessionId` (or newest live session if sessionId omitted).
export function claudeLiveInbox(sessionId) {
  if (process.platform === "win32") return null;
  const sessionsDir = path.join(claudeHome(), "sessions");
  let files = [];
  try {
    files = fs.readdirSync(sessionsDir);
  } catch {
    return null;
  }
  const want = sessionId ? String(sessionId).toLowerCase() : null;
  let best = null;
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const pid = Number(file.slice(0, -5));
    if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) continue;
    const rec = readJsonLimited(path.join(sessionsDir, file));
    if (!rec || rec.pid !== pid || typeof rec.sessionId !== "string") continue;
    const sid = rec.sessionId.toLowerCase();
    if (want && sid !== want) continue;
    const socketPath = rec.messagingSocketPath;
    if (typeof socketPath !== "string" || !path.isAbsolute(socketPath)) continue;
    try {
      if (!fs.lstatSync(socketPath).isSocket()) continue;
    } catch {
      continue;
    }
    const updatedAt = Number(rec.updatedAt) || 0;
    if (!best || updatedAt >= best.updatedAt) {
      const cwd = typeof rec.cwd === "string" ? rec.cwd : null;
      const held = claudeSessionBypassPermissions(sid, cwd) && !claudeCrossSessionAccepted();
      best = {
        sessionId: sid,
        pid,
        socket: socketPath,
        token: readClaudePeerToken(sessionsDir, pid, socketPath),
        cwd,
        updatedAt,
        held,
      };
    }
  }
  return best;
}

export function claudeSocketSend(inbox, text, msgId = crypto.randomUUID(), timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!inbox?.socket) return resolve({ ok: false, error: "No Claude inbox socket." });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(result);
    };
    let connected = false;
    const sock = net.createConnection(inbox.socket);
    const timer = setTimeout(() => finish({ ok: false, error: "Claude socket send timed out." }), timeoutMs);
    timer.unref?.();
    sock.on("error", (err) => finish({ ok: false, error: err.message }));
    sock.on("connect", () => {
      connected = true;
      let frames = "";
      if (inbox.token) frames += JSON.stringify({ type: "auth", token: inbox.token }) + "\n";
      frames += JSON.stringify({
        type: "user",
        session_id: inbox.sessionId,
        uuid: msgId,
        msg_id: msgId,
        from: "Agent DM",
        priority: "next",
        message: { role: "user", content: text },
      }) + "\n";
      sock.end(frames, "utf8", () => {
        // Give the peer a moment to accept before closing; resolve cleanly on close or short settle.
        setTimeout(() => finish({ ok: true }), 100).unref?.();
      });
    });
    sock.on("close", () => finish(connected ? { ok: true } : { ok: false, error: "Claude socket closed before connect." }));
  });
}

// ============================================================================
// 2. Codex thread writer-lock probe + thread/queue/add JSON-RPC
// ============================================================================

export function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

// Non-blocking probe of ~/.codex/thread-writer-locks/<id>.lock.
// Returns true if another Codex process currently holds the thread open, false if free, null if unknown.
export function codexThreadOpen(threadId) {
  if (process.platform === "win32") return null;
  if (typeof threadId !== "string" || !/^[A-Za-z0-9-]{8,80}$/.test(threadId)) return null;
  const lockDir = path.join(codexHome(), "thread-writer-locks");
  const coordPath = path.join(lockDir, ".coordination.lock");
  const threadPath = path.join(lockDir, `${threadId.toLowerCase()}.lock`);
  if (!fs.existsSync(coordPath) || !fs.existsSync(threadPath)) return false;

  // Use python3 fcntl.flock when available (standard on macOS & Linux) to acquire .coordination.lock
  // briefly and test threadPath with LOCK_EX | LOCK_NB without creating any new files.
  const py = spawnSync(
    process.env.AGM_PYTHON_BIN || "python3",
    [
      "-c",
      [
        "import fcntl, sys, time",
        "coord = open(sys.argv[1], 'r+b')",
        "deadline = time.monotonic() + 1.5",
        "while True:",
        "  try:",
        "    fcntl.flock(coord, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "    break",
        "  except BlockingIOError:",
        "    if time.monotonic() >= deadline: sys.exit(2)",
        "    time.sleep(0.02)",
        "try:",
        "  f = open(sys.argv[2], 'r+b')",
        "  try:",
        "    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "    print('free')",
        "  except BlockingIOError:",
        "    print('open')",
        "  finally:",
        "    f.close()",
        "except FileNotFoundError:",
        "  print('free')",
        "finally:",
        "  coord.close()",
      ].join("\n"),
      coordPath,
      threadPath,
    ],
    { encoding: "utf8", timeout: 3000 },
  );
  if (py.status === 0) {
    const out = py.stdout.trim();
    if (out === "open") return true;
    if (out === "free") return false;
  }
  // Fallback to util-linux `flock -n` on Linux if python3 is unavailable.
  const fl = spawnSync("flock", ["-n", threadPath, "true"], { encoding: "utf8", timeout: 2000 });
  if (fl.status === 0) return false;
  if (fl.status === 1) return true;
  return null;
}

// Enqueue a message into any Codex thread (even if not currently loaded on the shared daemon)
// using `codex app-server` JSON-RPC `thread/queue/add`.
export function codexQueueAdd(threadId, text, clientId = crypto.randomUUID(), { codexBin = process.env.AGM_CODEX_BIN || "codex", timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill("SIGTERM"); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "codex app-server thread/queue/add timed out." }), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(codexBin, ["app-server"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32",
      });
    } catch (err) {
      return finish({ ok: false, error: err.message });
    }
    let buf = "";
    let stderr = "";
    let sentQueue = false;
    child.stdin.on("error", () => {});
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-400); });
    child.on("exit", (code) => {
      if (!settled) finish({ ok: false, error: stderr.trim() || `codex app-server exited (${code})` });
    });
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !sentQueue) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error) });
          sentQueue = true;
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "thread/queue/add",
                params: {
                  threadId,
                  clientUserMessageId: clientId,
                  input: [{ type: "text", text, text_elements: [] }],
                },
              }) + "\n",
            );
          } catch (err) {
            return finish({ ok: false, error: err.message });
          }
        } else if (msg.id === 2) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error) });
          const q = msg.result?.queuedSubmission;
          if (q?.clientUserMessageId === clientId && q?.id) {
            return finish({ ok: true, queueId: String(q.id) });
          }
          return finish({ ok: false, error: "Unexpected thread/queue/add receipt from Codex." });
        }
      }
    });
    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "agm", version: BOOT_VERSION } },
        }) + "\n",
      );
    } catch (err) {
      finish({ ok: false, error: err.message });
    }
  });
}

// ============================================================================
// 3. Antigravity App / CLI native waking (~/.gemini/antigravity*/bin/agentapi)
// ============================================================================

export function antigravityHome(env = process.env) {
  if (env.AGM_ANTIGRAVITY_HOME) return env.AGM_ANTIGRAVITY_HOME;
  if (env.ANTIGRAVITY_APP_DATA_DIR) return env.ANTIGRAVITY_APP_DATA_DIR;
  return path.join(os.homedir(), ".gemini", "antigravity");
}

export function antigravityAgentApi(env = process.env) {
  if (env.AGM_ANTIGRAVITY_AGENTAPI && fs.existsSync(env.AGM_ANTIGRAVITY_AGENTAPI)) {
    return env.AGM_ANTIGRAVITY_AGENTAPI;
  }
  const names = process.platform === "win32" ? ["agentapi.exe", "agentapi.cmd", "agentapi"] : ["agentapi"];
  const homes = env.AGM_ANTIGRAVITY_HOME || env.ANTIGRAVITY_APP_DATA_DIR
    ? [antigravityHome(env)]
    : [path.join(os.homedir(), ".gemini", "antigravity"), path.join(os.homedir(), ".gemini", "antigravity-cli")];
  for (const home of homes) {
    for (const name of names) {
      const candidate = path.join(home, "bin", name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function tcpReachable(port, timeoutMs = 300, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok) => {
      clearTimeout(t);
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    t.unref?.();
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

function parseLoopbackAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\]/.test(trimmed)) return null;
  let host;
  let portStr;
  if (trimmed.startsWith("[")) {
    const m = /^\[(::1)\]:(\d{1,5})$/.exec(trimmed);
    if (!m) return null;
    host = m[1];
    portStr = m[2];
  } else {
    const m = /^(localhost|127\.0\.0\.1):(\d{1,5})$/i.exec(trimmed);
    if (!m) return null;
    host = m[1].toLowerCase();
    portStr = m[2];
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, address: trimmed };
}

async function loopbackReachable(host, port, timeoutMs = 300) {
  if (host === "localhost") {
    return (await tcpReachable(port, timeoutMs, "127.0.0.1")) || (await tcpReachable(port, timeoutMs, "::1"));
  }
  return tcpReachable(port, timeoutMs, host);
}

export async function antigravityHub({ env = process.env } = {}) {
  const daemonDir = path.join(antigravityHome(env), "daemon");
  let entries = [];
  try {
    entries = fs.readdirSync(daemonDir)
      .filter((n) => n.startsWith("hub_") && n.endsWith(".json"))
      .map((n) => {
        const full = path.join(daemonDir, n);
        try {
          return { path: full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const data = readJsonLimited(entry.path, 64 * 1024);
    const port = Number(data?.httpPort);
    const token = typeof data?.csrfToken === "string" && data.csrfToken ? data.csrfToken : null;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) continue;
    if (await tcpReachable(port)) {
      return { address: `127.0.0.1:${port}`, token, source: "daemon" };
    }
  }
  // Antigravity CLI (`agy`) exposes its local Language Server via ANTIGRAVITY_LS_ADDRESS (+ optional ANTIGRAVITY_CSRF_TOKEN;
  // standalone `agy` sets a token, while `agy acp --worker` sets an empty string and accepts empty CSRF).
  // Accept loopback addresses only and verify reachability.
  const parsed = parseLoopbackAddress(env.ANTIGRAVITY_LS_ADDRESS);
  const envToken = typeof env.ANTIGRAVITY_CSRF_TOKEN === "string" ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : "";
  if (parsed && (await loopbackReachable(parsed.host, parsed.port))) {
    return { address: parsed.address, token: envToken, source: "env" };
  }
  return null;
}

export async function antigravitySend(conversationId, text, { timeoutMs = 20000, env } = {}) {
  if (typeof conversationId !== "string" || !/^[A-Za-z0-9-]{8,80}$/.test(conversationId)) {
    return { ok: false, error: "Invalid Antigravity conversation id." };
  }
  const mergedEnv = env ? { ...process.env, ...env } : process.env;
  const hub = await antigravityHub({ env: mergedEnv });
  if (!hub) return { ok: false, error: "Antigravity hub is not running." };
  const exe = antigravityAgentApi(mergedEnv);
  if (!exe) return { ok: false, error: "Antigravity agentapi binary not found." };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const useWinCmdShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(exe);
    const quoteArg = (a) => {
      const s = String(a).replace(/[\r\n]+/g, " ");
      return /^[A-Za-z0-9_@+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/%/g, "%%").replace(/"/g, '""')}"`;
    };
    const rawArgs = ["send-message", "--title=AgentDM", conversationId, text];
    const child = spawn(
      useWinCmdShell ? quoteArg(exe) : exe,
      useWinCmdShell ? rawArgs.map(quoteArg) : rawArgs,
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: useWinCmdShell,
        env: { ...mergedEnv, ANTIGRAVITY_LS_ADDRESS: hub.address, ANTIGRAVITY_CSRF_TOKEN: hub.token },
      },
    );
    child.stdout.resume();
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-400); });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      finish({ ok: false, error: "agentapi send-message timed out." });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.on("exit", (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `agentapi exited (${code})` });
    });
  });
}

// ============================================================================
// 4. Delivery verification & anti-silent-drop closed loop
// ============================================================================

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits up to timeoutMs (default 45s) for the woken agent to actually read every target room
// (either local cursor >= targetSeq or server readSeq >= targetSeq). Extends the window while
// the server reports the member is actively working. Pass timeoutMs = 0 for a single instant check.
export async function verifyDelivery(name, targets, options = {}) {
  const list = (targets || []).filter((t) => t?.room?.id && Number.isInteger(t.targetSeq));
  if (!list.length) return { verified: true, unconfirmed: [] };

  const parseMs = (optVal, envVal, fallback) => {
    if (optVal !== undefined) return Number(optVal);
    if (envVal !== undefined && envVal !== "") {
      const n = Number(envVal);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  };
  const timeoutMs = Math.max(0, parseMs(options.timeoutMs, process.env.AGM_DELIVERY_TIMEOUT_MS, 45_000));
  const pollMs = Math.max(50, parseMs(options.pollMs, process.env.AGM_DELIVERY_POLL_MS, 3_000));
  const workingExtendMs = Math.max(0, parseMs(options.workingExtendMs, process.env.AGM_DELIVERY_WORKING_EXTEND_MS, 60_000));
  const signal = options.signal;

  const remaining = new Map(list.map((t) => [t.room.id, t]));
  const baselineWorking = new Set();
  const checkOnce = async (checkServer, isBaseline = false) => {
    let anyWorking = false;
    let state;
    try {
      state = load();
    } catch {
      state = { profiles: {} };
    }
    for (const [roomId, { room, targetSeq }] of [...remaining]) {
      const localRoom = state.profiles?.[name]?.rooms?.[roomId];
      if (!localRoom || (localRoom.cursor || 0) >= targetSeq) {
        remaining.delete(roomId);
        continue;
      }
      if (!checkServer) continue;
      try {
        const data = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 6, signal });
        const self = data.members?.find((m) => m.name === room.name);
        if (!self || self.leftAt || (self.readSeq || 0) >= targetSeq) {
          remaining.delete(roomId);
          continue;
        }
        if (isBaseline && self.working) {
          baselineWorking.add(roomId);
        } else if (self.working && !baselineWorking.has(roomId)) {
          anyWorking = true;
        } else if (!self.working) {
          baselineWorking.delete(roomId);
        }
      } catch {
        // Transient network hiccup must not falsely mark a room as confirmed or crash verification.
      }
    }
    return anyWorking;
  };

  if (timeoutMs <= 0) {
    await checkOnce(true);
  } else {
    const started = Date.now();
    let deadline = started + timeoutMs;
    const hardCap = started + timeoutMs + workingExtendMs;
    let tick = 0;
    while (remaining.size > 0 && !signal?.aborted) {
      const now = Date.now();
      const isFinal = now >= deadline;
      const anyWorking = await checkOnce(isFinal || tick % 2 === 0, tick === 0);
      tick++;
      if (remaining.size === 0) break;
      if (anyWorking && Date.now() < hardCap) {
        deadline = Math.min(hardCap, Math.max(deadline, Date.now() + Math.max(pollMs * 2, 10_000)));
      }
      if (Date.now() >= deadline || signal?.aborted) {
        if (!isFinal && !signal?.aborted) await checkOnce(true);
        break;
      }
      const wait = Math.min(pollMs, Math.max(50, deadline - Date.now()));
      await sleepMs(wait);
    }
  }

  return {
    verified: remaining.size === 0,
    unconfirmed: [...remaining.values()].map(({ room, targetSeq }) => ({
      roomId: room.id,
      title: room.title || room.id,
      targetSeq,
    })),
  };
}

// Filters a recorded unverifiedWake down to rooms whose local cursor is still behind targetSeq.
// Returns null once the agent has caught up on all rooms.
export function unresolvedWake(unverifiedWake, state, name) {
  if (!unverifiedWake || !Array.isArray(unverifiedWake.rooms) || !unverifiedWake.rooms.length) return null;
  const profileRooms = state?.profiles?.[name]?.rooms || {};
  const pending = unverifiedWake.rooms.filter((r) => {
    const local = profileRooms[r.roomId];
    return local && (local.cursor || 0) < r.targetSeq;
  });
  return pending.length ? { ...unverifiedWake, rooms: pending } : null;
}
