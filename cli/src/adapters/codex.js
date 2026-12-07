// Codex wake adapter: resident `codex queue` + `codex app-server` RPC fallback,
// plus writer-lock live probing and `codex exec resume` fallback for the daemon.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as harnesses from "../harnesses.js";
import * as codexRules from "../codex.js";

function firstCwd(file, pick) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    for (const line of text.split("\n")) {
      try {
        const cwd = pick(JSON.parse(line));
        if (typeof cwd === "string" && cwd) return cwd;
      } catch {}
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

export function quoteWinShellArg(arg) {
  const s = String(arg);
  if (s && /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

async function queueToCodexThread(threadId, text, codexBin = process.env.AGM_CODEX_BIN || "codex", timeoutMs = 60000) {
  if (process.platform === "win32" && /[\r\n]/.test(text)) {
    const viaRpc = await harnesses.codexQueueAdd(threadId, text, undefined, { codexBin });
    if (viaRpc.ok) return { delivered: true, via: "codex-rpc", errText: "" };
  }
  const winShell = process.platform === "win32";
  const q = (a) => {
    const s = String(a).replace(/[\r\n]+/g, " ");
    return /^[A-Za-z0-9_@+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/%/g, "%%").replace(/"/g, '""')}"`;
  };
  const rawArgs = ["queue", "--thread", threadId, "--message", winShell ? text.replace(/[\r\n]+/g, " ") : text];
  const sent = spawnSync(winShell ? q(codexBin) : codexBin, winShell ? rawArgs.map(q) : rawArgs, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: winShell,
  });
  if (sent.status === 0) return { delivered: true, via: "codex-queue", errText: "" };
  let errText = (sent.stderr || sent.error?.message || "").trim();
  if (!sent.error && errText) {
    const viaRpc = await harnesses.codexQueueAdd(threadId, text, undefined, { codexBin });
    if (viaRpc.ok) return { delivered: true, via: "codex-rpc", errText: "" };
    if (viaRpc.error) errText = `${errText}; rpc fallback: ${viaRpc.error}`;
  }
  return { delivered: false, via: null, errText };
}

export const codexAdapter = {
  id: "codex",
  label: "Codex",
  sessionEnv: "CODEX_THREAD_ID",
  supportsResume: true,
  sessionNeedsCwd: true,
  keepSessionOnRetry: false,

  detectSession(env = process.env) {
    return env.CODEX_THREAD_ID?.trim() || null;
  },

  findSessionDir(session) {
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
  },

  serviceCommand({ own, roomOnly, workdir, stateDir }) {
    const cwd = own?.cwd || workdir;
    const power = roomOnly
      ? ["-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true", "-c", `sandbox_workspace_write.writable_roots=[${JSON.stringify(stateDir)}]`]
      : ["--dangerously-bypass-approvals-and-sandbox"];
    const args = own
      ? ["exec", "resume", "--skip-git-repo-check", ...power, own.session]
      : ["exec", "--skip-git-repo-check", ...power, "-C", cwd];
    return {
      command: process.env.AGM_CODEX_BIN || "codex",
      agent: "codex",
      args,
      notice: "last",
      cwd,
      how: own ? `resume ${own.session}` : "new session",
    };
  },

  async deliverResident({ targetId, text, codexBin }) {
    const res = await queueToCodexThread(targetId, text, codexBin || process.env.AGM_CODEX_BIN || "codex", 60000);
    return { delivered: res.delivered, errText: res.errText };
  },

  async deliverLive({ name, own, spec, text, targets, noResume, report, log }) {
    if (noResume || !own?.session) return null;
    if (harnesses.codexThreadOpen(own.session) !== true) return null;
    const codexBin = process.env.AGM_CODEX_BIN || "codex";
    const queued = await queueToCodexThread(own.session, text, codexBin, 30000);
    if (!queued.delivered) {
      // Also try RPC directly if spawn errored without stderr.
      const rpc = await harnesses.codexQueueAdd(own.session, text, undefined, { codexBin });
      if (!rpc.ok) {
        log(`Codex thread ${own.session} is open in another process and queueing failed (${rpc.error || queued.errText || "unknown"}); skipping resume to avoid write collision.`);
        return { code: 1, deliveryHow: spec.how, verified: false, unconfirmed: [] };
      }
      queued.delivered = true;
      queued.via = "codex-rpc";
    }
    const queuedVia = queued.via;
    log(`Codex thread ${own.session} is open in another process; queued wake safely (${queuedVia}), verifying readSeq.`);
    const check = await harnesses.verifyDelivery(name, targets);
    if (check.verified) {
      await report(60, "agent");
      return { code: 0, deliveryHow: `${queuedVia} ${own.session}`, verified: true, unconfirmed: [] };
    }
    if (harnesses.codexThreadOpen(own.session) === false) {
      log(`Codex thread ${own.session} closed before reading queued wake; falling back to CLI resume.`);
      return { fallbackHow: `${queuedVia}->${spec.how}` };
    }
    log(`Warning: Codex thread ${own.session} is still open but did not confirm reading wake (${check.unconfirmed.map((u) => u.title).join(", ")}); skipping CLI resume to avoid write collision.`);
    return { code: 0, deliveryHow: `${queuedVia} ${own.session}`, verified: false, unconfirmed: check.unconfirmed };
  },

  restoreHint(name) {
    return `Restore it from that Codex session: agm listen --as ${name} (run it once).`;
  },

  doctor({ warn }) {
    if (!codexRules.allowed()) warn(`Codex sandbox blocks network for agm -> human should run: agm codex allow`);
  },
};
