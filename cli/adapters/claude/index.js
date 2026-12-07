// Claude Code wake adapter: local Unix socket inbox with automatic CLI `--resume` fallback.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyDelivery } from "../../src/delivery.js";
import * as hooks from "../../src/hooks.js";
import { firstCwd } from "../../src/util.js";
import { claudeLiveInbox, claudeSocketSend } from "./socket.js";
export * from "./socket.js";

export const claudeAdapter = {
  id: "claude",
  label: "Claude Code",
  sessionEnv: "CLAUDE_CODE_SESSION_ID",
  supportsResume: true,
  sessionNeedsCwd: true,
  keepSessionOnRetry: false,

  detectSession(env = process.env) {
    return env.CLAUDE_CODE_SESSION_ID?.trim() || null;
  },

  findSessionDir(session) {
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
  },

  serviceCommand({ own, roomOnly, workdir }) {
    const cwd = own?.cwd || workdir;
    const power = roomOnly ? ["--allowedTools", "Bash(agm:*)"] : ["--dangerously-skip-permissions"];
    const resume = own ? ["--resume", own.session] : [];
    // `--` ends variadic options like --allowedTools so the prompt is never swallowed as another tool name.
    return {
      command: process.env.AGM_CLAUDE_BIN || "claude",
      agent: "claude",
      args: ["-p", ...resume, ...power, "--"],
      notice: "last",
      cwd,
      how: own ? `resume ${own.session}` : "new session",
    };
  },

  async deliverLive({ name, own, spec, text, targets, noResume, report, log }) {
    if (noResume || !own?.session) return null;
    const inbox = claudeLiveInbox(own.session);
    if (inbox && !inbox.held) {
      const res = await claudeSocketSend(inbox, text);
      if (res.ok) {
        log(`Injected wake into live Claude session ${own.session} via Unix socket (pid ${inbox.pid}); verifying readSeq.`);
        const check = await verifyDelivery(name, targets);
        if (check.verified) {
          await report(60, "agent");
          return { code: 0, deliveryHow: `claude-socket ${own.session}`, verified: true, unconfirmed: [] };
        }
        log(`Claude socket wake was not confirmed read within window (${check.unconfirmed.map((u) => u.title).join(", ")}); falling back to CLI resume.`);
        return { fallbackHow: `claude-socket->${spec.how}` };
      }
    } else if (inbox?.held) {
      log(`Live Claude session ${own.session} is in bypassPermissions without crossSessionInbound="accept"; falling back to CLI resume.`);
    }
    return null;
  },

  restoreHint(name) {
    return hooks.hasClaudeWake(name)
      ? "The Claude wake hook restores it when that session next starts or ends a turn."
      : `Restore it from that session: agm listen --as ${name} as a background task.`;
  },

  doctor({ installedHooks, ok, warn }) {
    if (hooks.claudeSupportsRewake() && !installedHooks.includes("claude")) {
      warn("Claude Code >= 2.1.296 supports native zero-gap wake hooks -> run: agm hooks install claude");
    }
    const inbox = claudeLiveInbox(process.env.CLAUDE_CODE_SESSION_ID);
    if (inbox && !inbox.held) ok(`Claude live inbox socket available (pid ${inbox.pid})`);
    else if (inbox?.held) warn('Claude live session is in bypassPermissions without crossSessionInbound="accept" -> run: agm claude allow');
  },
};
