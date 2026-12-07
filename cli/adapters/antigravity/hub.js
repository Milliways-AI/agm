// Antigravity App & CLI (`agy`) local hub discovery and `agentapi send-message` wake transport.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { readJsonLimited } from "../../src/util.js";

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
