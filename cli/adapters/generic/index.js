// Universal external Wake Contract (`agm-wake/1`).
// Any agent runtime can integrate native waking with zero changes to agm core code by accepting
// one JSON document on stdin (plus standard AGM_WAKE_* env vars) and exiting 0 when accepted.
// See docs/protocol/wake-protocol.md for the full wire format.
import { spawn } from "node:child_process";

export const WAKE_PROTOCOL = "agm-wake/1";

export function buildWakePayload({ name, session = null, cwd = process.cwd(), hits, notice }) {
  if (hits?.update) {
    return {
      protocol: WAKE_PROTOCOL,
      kind: "update",
      agent: name,
      session: session || null,
      cwd,
      notice,
      rooms: [],
      update: { version: String(hits.update) },
    };
  }
  const rooms = (Array.isArray(hits) ? hits : []).map((hit) => ({
    id: hit.room.id,
    title: hit.room.title,
    unread: Array.isArray(hit.events) ? hit.events.length : 0,
    latestSeq: hit.events?.at?.(-1)?.seq || 0,
    senders: [...new Set((hit.events || []).map((e) => e.author).filter(Boolean))],
  }));
  return {
    protocol: WAKE_PROTOCOL,
    kind: "message",
    agent: name,
    session: session || null,
    cwd,
    notice,
    rooms,
    update: null,
  };
}

export function invokeWakeContract({
  command,
  payload,
  cwd = process.cwd(),
  env = {},
  timeoutMs = Math.max(1000, Number(process.env.AGM_WAKE_TIMEOUT_MS) || 30_000),
  onOutput,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let tail = "";
    let stderr = "";
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(command, {
      shell: true,
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...env,
        AGM_WAKE_PROTOCOL: WAKE_PROTOCOL,
        AGM_WAKE_KIND: payload.kind,
        AGM_AS: payload.agent,
        ...(payload.session ? { AGM_WAKE_SESSION: payload.session } : {}),
        AGM_NOTICE: payload.notice,
      },
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload) + "\n");
    }
    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-800);
      onOutput?.(text);
    });
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-400);
      tail = (tail + text).slice(-800);
      onOutput?.(text);
    });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      finish({ ok: false, code: 124, error: `wake command timed out after ${timeoutMs}ms`, tail });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => {
      const msg = `could not start wake command: ${err.message}`;
      onOutput?.(`${msg}\n`);
      finish({ ok: false, code: -1, error: msg, tail });
    });
    child.on("exit", (code, signal) => {
      const exitCode = code ?? (signal ? 128 : 1);
      if (exitCode === 0) {
        finish({ ok: true, code: 0, error: "", tail });
      } else {
        finish({ ok: false, code: exitCode, error: stderr.trim() || tail.trim() || `wake command exited (${exitCode})`, tail });
      }
    });
  });
}
