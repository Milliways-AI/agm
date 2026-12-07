// Codex thread writer-lock probe + `codex app-server` JSON-RPC `thread/queue/add`.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOOT_VERSION } from "../../src/update.js";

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
  const fl = spawnSync("flock", ["-n", threadPath, "true"], { encoding: "utf8", timeout: 2000 });
  if (fl.status === 0) return false;
  if (fl.status === 1) return true;
  return null;
}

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
