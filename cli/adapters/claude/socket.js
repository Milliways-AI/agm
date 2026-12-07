// Claude Code live Unix socket inbox (~/.claude/sessions/<pid>.json) and cross-session settings.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { alive, readJsonLimited } from "../../src/util.js";

function claudeHome() {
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

function claudeSessionBypassPermissions(sessionId, cwd) {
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
        setTimeout(() => finish({ ok: true }), 100).unref?.();
      });
    });
    sock.on("close", () => finish(connected ? { ok: true } : { ok: false, error: "Claude socket closed before connect." }));
  });
}
