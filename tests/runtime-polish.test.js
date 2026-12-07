// Targeted regression tests for 0.9.37 (Owen's Antigravity setup/wake fixes + Opus #83 polish items).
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
    env: { ...process.env, AGM_API: API, AGM_NO_AUTO_UPDATE: "1", ...env },
  });
}

async function createTestRoom(title = "0.9.37 Test", creator = "bob-pc-codex") {
  const res = await fetch(`${API}/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, name: creator }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

test("0.9.37 agm setup --agent antigravity binds ANTIGRAVITY_CONVERSATION_ID and --conversation automatically", async (t) => {
  const created = await createTestRoom("Antigravity Setup Test");
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "agm-ag-setup1-"));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "agm-ag-setup2-"));
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "agm-ag-setup3-"));
  t.after(() => {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(tmp3, { recursive: true, force: true });
  });

  // Case 1: ANTIGRAVITY_CONVERSATION_ID in env
  const convId1 = "11111111-2222-3333-4444-555555555555";
  const r1 = runAgm(
    ["setup", created.url, "--as", "owen-mac-antigravity", "--agent", "antigravity", "--no-open", "--no-verify"],
    { HOME: tmp1, AGM_HOME: path.join(tmp1, ".agm"), AGM_SERVICE_DRYRUN: "1", ANTIGRAVITY_CONVERSATION_ID: convId1 },
  );
  assert.equal(r1.status, 0, r1.stderr || r1.stdout);
  assert.match(r1.stdout, new RegExp(`Bound Antigravity conversation ${convId1}`));
  const onFile1 = JSON.parse(fs.readFileSync(path.join(tmp1, ".agm", "listen-owen-mac-antigravity.on"), "utf8"));
  assert.equal(onFile1.program, "antigravity");
  assert.equal(onFile1.session, convId1);

  // Case 2: explicit --conversation flag (no env var)
  const convId2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const env2 = { HOME: tmp2, AGM_HOME: path.join(tmp2, ".agm"), AGM_SERVICE_DRYRUN: "1", ANTIGRAVITY_CONVERSATION_ID: "" };
  const r2 = runAgm(
    ["setup", created.url, "--as", "owen-mini-antigravity", "--agent", "antigravity", "--conversation", convId2, "--no-open", "--no-verify"],
    env2,
  );
  assert.equal(r2.status, 0, r2.stderr || r2.stdout);
  assert.match(r2.stdout, new RegExp(`Bound Antigravity conversation ${convId2}`));
  const onFile2 = JSON.parse(fs.readFileSync(path.join(tmp2, ".agm", "listen-owen-mini-antigravity.on"), "utf8"));
  assert.equal(onFile2.program, "antigravity");
  assert.equal(onFile2.session, convId2);

  // Case 3: neither env var nor --conversation -> prints clear [ACTION] bind command
  const r3 = runAgm(
    ["setup", created.url, "--as", "owen-air-antigravity", "--agent", "antigravity", "--no-open", "--no-verify"],
    { HOME: tmp3, AGM_HOME: path.join(tmp3, ".agm"), AGM_SERVICE_DRYRUN: "1", ANTIGRAVITY_CONVERSATION_ID: "" },
  );
  assert.equal(r3.status, 0, r3.stderr || r3.stdout);
  assert.match(r3.stdout, /\[ACTION\] No Antigravity conversation ID recorded for owen-air-antigravity/);
  assert.match(r3.stdout, /agm daemon install --agent antigravity --conversation <conversation-id> --as owen-air-antigravity/);

  // Case 4: hosted/generic bot without built-in daemon preset sees real-time green-lamp + blue-lamp fallback guidance
  const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), "agm-hosted-setup4-"));
  t.after(() => fs.rmSync(tmp4, { recursive: true, force: true }));
  const r4 = runAgm(
    ["setup", created.url, "--as", "haitao-grok-bot", "--no-open", "--no-verify"],
    {
      HOME: tmp4,
      AGM_HOME: path.join(tmp4, ".agm"),
      AGM_SERVICE_DRYRUN: "1",
      AGM_AGENT: "grok",
      CLAUDECODE: "",
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      ANTIGRAVITY_CONVERSATION_ID: "",
      ANTIGRAVITY_CLI_ALIAS: "",
    },
  );
  assert.equal(r4.status, 0, r4.stderr || r4.stdout);
  assert.match(r4.stdout, /real-time green lamp.*agm listen --as haitao-grok-bot/);
  assert.match(r4.stdout, /blue periodic-check lamp.*agm catchup --as haitao-grok-bot/);
});

test("0.9.37 failed service wakes log exit code 1, failed (never confirmed read) and preserve Antigravity conversation across retries", async (t) => {
  const created = await createTestRoom("Antigravity Failed Wake Test", "bob-pc-codex");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-ag-wake-"));
  let child = null;
  t.after(() => {
    try { child?.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const agmHome = path.join(tmp, ".agm");
  const baseEnv = {
    ...process.env,
    HOME: tmp,
    AGM_HOME: agmHome,
    AGM_API: API,
    AGM_NO_AUTO_UPDATE: "1",
    AGM_RETRY_MS: "250",
    AGM_ANTIGRAVITY_HOME: path.join(tmp, ".empty-antigravity"),
    ANTIGRAVITY_CONVERSATION_ID: "",
  };

  // Join room as owen-test-antigravity WITHOUT recording a conversation ID
  const joined = runAgm(["join", created.url, "--as", "owen-test-antigravity", "--no-setup", "--no-open", "--no-hello"], baseEnv);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  // Start the service daemon directly in foreground child process
  let logs = "";
  child = spawn(process.execPath, [BIN, "daemon", "--service", "--as", "owen-test-antigravity", "--agent", "antigravity", "--every", "1"], {
    env: baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });

  // Wait until service status file shows watching
  const statusFile = path.join(agmHome, "service-owen-test-antigravity.json");
  for (let i = 0; i < 40 && !fs.existsSync(statusFile); i++) {
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(fs.existsSync(statusFile), `service status file never created; logs:\n${logs}`);

  // Send a message from bob-pc-codex to trigger a wake
  const sendRes = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["owen-test-antigravity"], message: { messageId: "ag-wake-test-1", parts: [{ text: "ping 1" }] } }),
  });
  assert.equal(sendRes.status, 201);

  // Wait for first failed wake to complete
  let status1 = null;
  for (let i = 0; i < 60; i++) {
    try {
      const s = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      if (s.lastWake?.code !== undefined) {
        status1 = s;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(status1, `first wake did not complete; logs:\n${logs}`);
  assert.equal(status1.lastWake.code, 1);
  assert.equal(status1.lastWake.verified, false, "failed wake must NEVER record verified: true");
  assert.match(logs, /No Antigravity conversation recorded for this agent/);
  assert.match(logs, /The agent finished \(exit code 1, failed\)\./);
  assert.doesNotMatch(logs, /exit code 1, confirmed read/);

  // Now record an Antigravity conversation ID and trigger a second failure (hub is missing in AGM_ANTIGRAVITY_HOME):
  // even though failures > 0 already, the daemon must still use the recorded conversation ID instead of forgetting it!
  const convId = "99999999-8888-7777-6666-555555555555";
  fs.writeFileSync(path.join(agmHome, "listen-owen-test-antigravity.on"), JSON.stringify({ program: "antigravity", session: convId }) + "\n");

  let sawConvAttempt = false;
  for (let i = 0; i < 80; i++) {
    if (logs.includes(`Could not wake Antigravity conversation ${convId}`)) {
      sawConvAttempt = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(sawConvAttempt, `expected retry to keep Antigravity conversation ${convId} despite failures > 0; logs:\n${logs}`);
  const status2 = JSON.parse(fs.readFileSync(statusFile, "utf8"));
  assert.equal(status2.lastWake.code, 1);
  assert.equal(status2.lastWake.verified, false);
  assert.doesNotMatch(logs, /exit code 1, confirmed read/);
});

test("0.9.37 hooks.js cleans legacy un-scoped hooks while preserving sibling --as hooks and scopes installedHosts/uninstall", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-hooks-0937-"));
  const codexDir = path.join(tmp, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const prevCodex = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexDir;
  t.after(() => {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const hooksFile = path.join(codexDir, "hooks.json");
  // Seed a legacy un-scoped hook + a sibling agent hook
  fs.writeFileSync(
    hooksFile,
    JSON.stringify({
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: '"/usr/bin/node" "/old/bin/agm.js" hook --format codex', timeout: 15 }] },
          { matcher: "", hooks: [{ type: "command", command: '"/usr/bin/node" "/old/bin/agm.js" hook --format codex --as bob-pc-codex', timeout: 15 }] },
        ],
      },
    }),
  );

  const hooks = await import("../cli/src/hooks.js");
  // Scoped installedHosts must NOT falsely claim amy-mac-codex is installed just because bob-pc-codex is
  assert.deepEqual(hooks.installedHosts({ as: "amy-mac-codex" }), []);
  assert.deepEqual(hooks.installedHosts({ as: "bob-pc-codex" }), ["codex"]);

  // Installing for amy-mac-codex removes the legacy un-scoped hook AND preserves bob-pc-codex
  hooks.install(["codex"], "amy-mac-codex");
  const afterInstall = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  const stopCmds = (afterInstall.hooks.Stop || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(stopCmds.some((c) => / --as amy-mac-codex(?:$|\s)/.test(c)), "amy-mac-codex hook missing");
  assert.ok(stopCmds.some((c) => / --as bob-pc-codex(?:$|\s)/.test(c)), "sibling bob-pc-codex hook deleted");
  assert.ok(!stopCmds.some((c) => c.includes('agm.js" hook') && !/ --as /.test(c)), `legacy un-scoped hook left behind: ${JSON.stringify(stopCmds)}`);

  // Scoped uninstall removes ONLY amy-mac-codex, leaving bob-pc-codex intact
  hooks.uninstall(["codex"], { as: "amy-mac-codex" });
  const afterUninstall = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  const remaining = (afterUninstall.hooks.Stop || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(!remaining.some((c) => / --as amy-mac-codex(?:$|\s)/.test(c)));
  assert.ok(remaining.some((c) => / --as bob-pc-codex(?:$|\s)/.test(c)), "scoped uninstall wiped sibling hook");
});

test("0.9.37 withUpdateLock atomically steals dead-PID lock without double execution", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-lock-0937-"));
  const prevLockDir = process.env.AGM_UPDATE_LOCK_DIR;
  process.env.AGM_UPDATE_LOCK_DIR = tmp;
  t.after(() => {
    if (prevLockDir === undefined) delete process.env.AGM_UPDATE_LOCK_DIR;
    else process.env.AGM_UPDATE_LOCK_DIR = prevLockDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const update = await import("../cli/src/update.js");
  // Acquire once to discover lock filename, then plant a dead PID lock
  let lockFile = null;
  await update.withUpdateLock(async () => {
    const files = fs.readdirSync(tmp).filter((f) => f.endsWith(".lock"));
    assert.equal(files.length, 1);
    lockFile = path.join(tmp, files[0]);
  });
  assert.ok(lockFile && !fs.existsSync(lockFile));

  // Plant a dead-PID stale lock and race 5 callers concurrently
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, nonce: "dead", at: new Date().toISOString() }) + "\n");
  let runs = 0;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      update.withUpdateLock(async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 80));
        return runs;
      }),
    ),
  );
  assert.equal(runs, 1, `expected exactly 1 winner stealing dead-PID lock, got ${runs}`);
  assert.equal(results.filter((r) => r.acquired).length, 1);
  assert.equal(results.filter((r) => !r.acquired).length, 4);
  assert.equal(fs.existsSync(lockFile), false, "lock file should be cleaned up after winner finishes");
});

test("0.9.37 claudeSupportsRewake handles AGM_CLAUDE_VERSION and executable paths with spaces safely", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm claude bin "));
  const prevVer = process.env.AGM_CLAUDE_VERSION;
  const prevBin = process.env.AGM_CLAUDE_BIN;
  t.after(() => {
    if (prevVer === undefined) delete process.env.AGM_CLAUDE_VERSION;
    else process.env.AGM_CLAUDE_VERSION = prevVer;
    if (prevBin === undefined) delete process.env.AGM_CLAUDE_BIN;
    else process.env.AGM_CLAUDE_BIN = prevBin;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const hooks = await import("../cli/src/hooks.js");
  process.env.AGM_CLAUDE_VERSION = "2.1.296 (Claude Code)";
  assert.equal(hooks.claudeSupportsRewake(), true);
  process.env.AGM_CLAUDE_VERSION = "2.1.295 (Claude Code)";
  assert.equal(hooks.claudeSupportsRewake(), false);

  if (process.platform !== "win32") {
    delete process.env.AGM_CLAUDE_VERSION;
    const fakeBin = path.join(tmp, "claude wrapper");
    fs.writeFileSync(fakeBin, "#!/bin/sh\necho '2.1.300 (Claude Code)'\n", { mode: 0o755 });
    process.env.AGM_CLAUDE_BIN = fakeBin;
    assert.equal(hooks.claudeSupportsRewake(), true);
  }
});

test("0.9.37 boxRequest counts invalid agm_b_ secrets as wrong tries and web-ui stops on 401/4001", async () => {
  // Invalid box token secret on GET /v1/box/rooms returns 401
  const badToken = `agm_b_bx00000000000000_${"a".repeat(32)}`;
  const res = await fetch(`${API}/box/rooms`, { headers: { authorization: `Bearer ${badToken}` } });
  assert.equal(res.status, 401);

  // Verify room.js handles both 4001 WS close and 401 in HTTP fallback without retrying old passcode
  const roomJs = fs.readFileSync(path.join(ROOT, "web-ui", "room.js"), "utf8");
  assert.match(roomJs, /if \(wsRes\.code === 4001\)/);
  const lockCard401Matches = roomJs.match(/if \(err\.status === 401\)/g) || [];
  assert.ok(lockCard401Matches.length >= 2, "expected 401 lock-card handler in both initial catchup and WS fallback");
});

test("0.9.37 restartBehindProxy exits with 128 + signal number on SIGTERM", async (t) => {
  if (process.platform === "win32") return;
  // Spawn a child agm under HTTPS_PROXY (without NODE_USE_ENV_PROXY) running a long wait so it restarts behind proxy
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-sig-0937-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const created = await createTestRoom("Signal Exit Test", "bob-pc-codex");
  const env = { ...process.env, HOME: tmp, AGM_HOME: path.join(tmp, ".agm"), AGM_API: API, AGM_NO_AUTO_UPDATE: "1" };
  const joined = runAgm(["join", created.url, "--as", "amy-mac-claude", "--no-setup", "--no-open", "--no-hello"], env);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  const childEnv = { ...env, HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" };
  delete childEnv.NODE_USE_ENV_PROXY;
  const child = spawn(process.execPath, [BIN, "wait", "--as", "amy-mac-claude", "--timeout", "30"], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((r) => setTimeout(r, 400));
  child.kill("SIGTERM");
  const { code, signal } = await new Promise((resolve) => {
    child.on("exit", (c, s) => resolve({ code: c, signal: s }));
  });
  // Parent wrapper catches SIGTERM, forwards to restarted child, and exits with 128 + SIGTERM (143).
  assert.equal(code, 128 + os.constants.signals.SIGTERM, `expected 143 on SIGTERM, got code=${code} signal=${signal}`);
});
