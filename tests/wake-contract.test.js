// Regression tests for the unified Wake Adapter Registry and universal `agm-wake/1` Wake Contract.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "cli", "bin", "agm.js");
const API = process.env.AGM_TEST_API || "http://127.0.0.1:8787/v1";

function runAgm(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      AGM_API: API,
      AGM_NO_AUTO_UPDATE: "1",
      AGM_NO_BROWSER: "1",
      ...env,
    },
  });
}

async function createTestRoom(title = "Wake Contract Test", creator = "bob-pc-codex") {
  const res = await fetch(`${API}/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, name: creator }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

function makeWakeScript(dir, outFile, { failFirstFile } = {}) {
  const scriptPath = path.join(dir, "wake-adapter.mjs");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const raw = fs.readFileSync(0, "utf8").trim();
const payload = JSON.parse(raw);
${failFirstFile ? `if (!fs.existsSync(${JSON.stringify(failFirstFile)})) {
  fs.writeFileSync(${JSON.stringify(failFirstFile)}, "failed-once\\n");
  process.stderr.write("transient wake failure\\n");
  process.exit(2);
}` : ""}
const rec = {
  payload,
  env: {
    protocol: process.env.AGM_WAKE_PROTOCOL,
    kind: process.env.AGM_WAKE_KIND,
    as: process.env.AGM_AS,
    session: process.env.AGM_WAKE_SESSION || null,
    hasNotice: !!process.env.AGM_NOTICE,
  },
};
fs.appendFileSync(${JSON.stringify(outFile)}, JSON.stringify(rec) + "\\n");
`,
    { mode: 0o755 },
  );
  return `${process.execPath} ${scriptPath}`;
}

test("wake adapter registry exposes consistent contracts for all built-in agents and agm-wake/1", async () => {
  const adapters = await import("../cli/src/adapters/index.js");
  assert.deepEqual([...adapters.SUPPORTED_AGENTS], ["claude", "codex", "gemini", "opencode", "antigravity"]);
  assert.equal(adapters.WAKE_PROTOCOL, "agm-wake/1");

  for (const id of adapters.SUPPORTED_AGENTS) {
    const adapter = adapters.getAdapter(id);
    assert.ok(adapter, `missing adapter for ${id}`);
    assert.equal(adapter.id, id);
    assert.equal(typeof adapter.detectSession, "function");
    assert.equal(typeof adapter.serviceCommand, "function");
    const spec = adapters.planServiceWake({ agent: id, workdir: "/tmp", stateDir: "/tmp" }, null);
    assert.ok(spec && typeof spec.how === "string");
  }

  // Session detection via registry
  assert.equal(adapters.detectSession("claude", { CLAUDE_CODE_SESSION_ID: "claude-sess-1" }), "claude-sess-1");
  assert.equal(adapters.detectSession("codex", { CODEX_THREAD_ID: "codex-thread-1" }), "codex-thread-1");
  assert.equal(adapters.detectSession("antigravity", { ANTIGRAVITY_CONVERSATION_ID: "agy-conv-1" }), "agy-conv-1");
  assert.equal(adapters.detectSession("unknown-runtime", { CLAUDE_CODE_SESSION_ID: "x" }), null);

  // External wake-cmd plan
  const wakeSpec = adapters.planServiceWake({ wakeCmd: "node wake.js", workdir: "/tmp", stateDir: "/tmp" }, null);
  assert.equal(wakeSpec.wakeContract, true);
  assert.equal(wakeSpec.how, "wake-cmd");
  assert.match(adapters.restoreHint("wake-cmd", "alice-pc-mytool"), /agm listen --wake-cmd/);
});

test("resident agm listen --wake-cmd delivers agm-wake/1 JSON on stdin and retries after transient failure", async (t) => {
  const created = await createTestRoom("Wake Contract Resident");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-wake-resident-"));
  const agmHome = path.join(tmp, ".agm");
  const outFile = path.join(tmp, "wakes.jsonl");
  const failFlag = path.join(tmp, "failed-once");
  const wakeCmd = makeWakeScript(tmp, outFile, { failFirstFile: failFlag });

  const env = {
    HOME: tmp,
    AGM_HOME: agmHome,
    AGM_AGENT: "mytool",
    AGM_DELIVERY_TIMEOUT_MS: "250",
    AGM_DELIVERY_POLL_MS: "80",
  };
  let residentPid = null;
  t.after(() => {
    runAgm(["listen", "--stop", "--as", "alice-box-mytool"], env);
    if (residentPid) {
      try { process.kill(residentPid, "SIGTERM"); } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const joined = runAgm(["join", created.url, "--as", "alice-box-mytool", "--no-setup", "--no-open", "--no-hello"], env);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  // Reject newline injection in --wake-cmd
  const bad = runAgm(["listen", "--wake-cmd", "echo ok\nrm -rf /", "--as", "alice-box-mytool"], env);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /must not contain line breaks/);

  const started = runAgm(
    ["listen", "--wake-cmd", wakeCmd, "--session", "mytool-sess-001", "--every", "1", "--as", "alice-box-mytool"],
    env,
  );
  assert.equal(started.status, 0, started.stderr || started.stdout);
  residentPid = Number(/\(process (\d+)\)/.exec(started.stdout)?.[1]) || null;
  assert.match(started.stdout, /agm-wake\/1/);

  let status = null;
  for (let i = 0; i < 30; i++) {
    status = runAgm(["listen", "--status", "--as", "alice-box-mytool"], env);
    if (status.status === 0 && /waking via wake-cmd session mytool-sess-001/.test(status.stdout)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(status.status, 0, status.stderr || status.stdout);
  assert.match(status.stdout, /waking via wake-cmd session mytool-sess-001/);

  const sendRes = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["alice-box-mytool"], message: { messageId: "wake-contract-1", parts: [{ text: "ping universal adapter" }] } }),
  });
  assert.equal(sendRes.status, 201);

  // First attempt fails (exit 2), resident listener keeps unread and retries after backoff -> succeeds on second attempt.
  let rec = null;
  for (let i = 0; i < 90; i++) {
    if (fs.existsSync(outFile)) {
      const lines = fs.readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length) {
        rec = JSON.parse(lines[0]);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(fs.existsSync(failFlag), "expected first wake attempt to trigger transient failure");
  assert.ok(rec, "resident listener did not retry and deliver agm-wake/1 payload");
  assert.equal(rec.payload.protocol, "agm-wake/1");
  assert.equal(rec.payload.kind, "message");
  assert.equal(rec.payload.agent, "alice-box-mytool");
  assert.equal(rec.payload.session, "mytool-sess-001");
  assert.equal(rec.payload.rooms.length, 1);
  assert.equal(rec.payload.rooms[0].title, "Wake Contract Resident");
  assert.equal(rec.payload.rooms[0].unread, 1);
  assert.deepEqual(rec.payload.rooms[0].senders, ["bob-pc-codex"]);
  assert.match(rec.payload.notice, /ping universal adapter/);
  assert.equal(rec.env.protocol, "agm-wake/1");
  assert.equal(rec.env.kind, "message");
  assert.equal(rec.env.as, "alice-box-mytool");
  assert.equal(rec.env.session, "mytool-sess-001");
  assert.equal(rec.env.hasNotice, true);
});

test("agm daemon install/serve --wake-cmd generates safe unit file and delivers agm-wake/1 JSON payload", async (t) => {
  const created = await createTestRoom("Wake Contract Daemon");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-wake-daemon-"));
  const agmHome = path.join(tmp, ".agm");
  const xdg = path.join(tmp, ".config");
  const outFile = path.join(tmp, "daemon-wakes.jsonl");
  const wakeCmd = makeWakeScript(tmp, outFile);

  let daemonChild = null;
  t.after(async () => {
    if (daemonChild && daemonChild.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { daemonChild.kill("SIGKILL"); } catch {}
          resolve();
        }, 1500);
        daemonChild.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try { daemonChild.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const env = {
    HOME: tmp,
    XDG_CONFIG_HOME: xdg,
    AGM_HOME: agmHome,
    AGM_AGENT: "mytool",
    AGM_SERVICE_PLATFORM: "linux",
    AGM_SERVICE_DRYRUN: "1",
  };
  const joined = runAgm(["join", created.url, "--as", "alice-daemon-mytool", "--no-setup", "--no-open", "--no-hello"], env);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  // Security guard: newline injection in --wake-cmd must be rejected before unit file generation
  const badInstall = runAgm(
    ["daemon", "install", "--wake-cmd", "node ok.js\nExecStart=/bin/sh", "--as", "alice-daemon-mytool"],
    env,
  );
  assert.notEqual(badInstall.status, 0);
  assert.match(badInstall.stderr, /must not contain line breaks/);

  const installed = runAgm(
    ["daemon", "install", "--wake-cmd", wakeCmd, "--session", "daemon-sess-99", "--as", "alice-daemon-mytool"],
    env,
  );
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  const unitText = fs.readFileSync(path.join(xdg, "systemd", "user", "agm-alice-daemon-mytool.service"), "utf8");
  assert.match(unitText, /--wake-cmd/);
  assert.match(unitText, /--session daemon-sess-99/);

  let logs = "";
  daemonChild = spawn(
    process.execPath,
    [BIN, "daemon", "--service", "--as", "alice-daemon-mytool", "--wake-cmd", wakeCmd, "--session", "daemon-sess-99", "--workdir", tmp, "--every", "1"],
    {
      env: {
        ...process.env,
        HOME: tmp,
        AGM_HOME: agmHome,
        AGM_API: API,
        AGM_NO_AUTO_UPDATE: "1",
        AGM_DELIVERY_TIMEOUT_MS: "200",
        AGM_DELIVERY_POLL_MS: "80",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  daemonChild.stdout.on("data", (d) => { logs += d.toString(); });
  daemonChild.stderr.on("data", (d) => { logs += d.toString(); });

  const statusFile = path.join(agmHome, "service-alice-daemon-mytool.json");
  for (let i = 0; i < 40 && !fs.existsSync(statusFile); i++) {
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(fs.existsSync(statusFile), `daemon status never appeared; logs:\n${logs}`);

  const sendRes = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["alice-daemon-mytool"], message: { messageId: "wake-daemon-1", parts: [{ text: "hello daemon wake contract" }] } }),
  });
  assert.equal(sendRes.status, 201);

  let rec = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(outFile)) {
      const lines = fs.readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length) {
        rec = JSON.parse(lines[0]);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(rec, `daemon did not deliver agm-wake/1 payload; logs:\n${logs}`);
  assert.equal(rec.payload.protocol, "agm-wake/1");
  assert.equal(rec.payload.kind, "message");
  assert.equal(rec.payload.agent, "alice-daemon-mytool");
  assert.equal(rec.payload.session, "daemon-sess-99");
  assert.equal(rec.payload.cwd, tmp);
  assert.equal(rec.payload.rooms.length, 1);
  assert.equal(rec.payload.rooms[0].title, "Wake Contract Daemon");
  assert.equal(rec.env.protocol, "agm-wake/1");
});
