// Regression tests for Antigravity CLI (`agy`) env-based hub discovery, resident agentapi waking, and daemon auth env.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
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

async function createTestRoom(title = "Antigravity CLI Test", creator = "bob-pc-codex") {
  const res = await fetch(`${API}/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, name: creator }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function listenLoopback(host = "127.0.0.1") {
  const server = net.createServer((s) => s.end());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  return { server, port: server.address().port };
}

function makeFakeAgentApi(agDir, logFile) {
  fs.mkdirSync(path.join(agDir, "bin"), { recursive: true });
  const exe = path.join(agDir, "bin", "agentapi");
  fs.writeFileSync(
    exe,
    `#!/usr/bin/env node
import fs from "node:fs";
const rec = {
  argv: process.argv.slice(2),
  addr: process.env.ANTIGRAVITY_LS_ADDRESS,
  csrf: process.env.ANTIGRAVITY_CSRF_TOKEN,
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(rec) + "\\n");
`,
    { mode: 0o755 },
  );
  return exe;
}

test("antigravityHub supports Antigravity CLI env vars, enforces loopback-only addresses, and prefers daemon hub files", async (t) => {
  const harnesses = await import("../cli/adapters/antigravity/hub.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-agy-hub-"));
  const { server: cliServer, port: cliPort } = await listenLoopback("127.0.0.1");
  t.after(() => {
    cliServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1) CLI env discovery with no daemon/ directory at all
  const cliEnv = {
    ANTIGRAVITY_APP_DATA_DIR: tmp,
    ANTIGRAVITY_LS_ADDRESS: `localhost:${cliPort}`,
    ANTIGRAVITY_CSRF_TOKEN: "cli-csrf-123",
  };
  const hub1 = await harnesses.antigravityHub({ env: cliEnv });
  assert.deepEqual(hub1, { address: `localhost:${cliPort}`, token: "cli-csrf-123", source: "env" });

  // 2) Reject non-loopback, malformed, or unreachable addresses; allow empty CSRF token (agy acp --worker)
  for (const badAddr of [
    `192.168.1.10:${cliPort}`,
    `example.com:${cliPort}`,
    `http://127.0.0.1:${cliPort}`,
    "localhost:0",
    "localhost:70000",
    "127.0.0.1:abc",
    `localhost:${cliPort} --flag`,
  ]) {
    const res = await harnesses.antigravityHub({
      env: { ANTIGRAVITY_APP_DATA_DIR: tmp, ANTIGRAVITY_LS_ADDRESS: badAddr, ANTIGRAVITY_CSRF_TOKEN: "tok" },
    });
    assert.equal(res, null, `expected null for bad address: ${badAddr}`);
  }
  const hubEmptyCsrf = await harnesses.antigravityHub({
    env: { ANTIGRAVITY_APP_DATA_DIR: tmp, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${cliPort}`, ANTIGRAVITY_CSRF_TOKEN: "" },
  });
  assert.deepEqual(hubEmptyCsrf, { address: `127.0.0.1:${cliPort}`, token: "", source: "env" });

  // 3) antigravitySend uses CLI env hub & invokes bin/agentapi directly
  const logFile = path.join(tmp, "agentapi.jsonl");
  makeFakeAgentApi(tmp, logFile);
  const convId = "12345678-1234-1234-1234-1234567890ab";
  const sent = await harnesses.antigravitySend(convId, "hello cli wake", { env: cliEnv });
  assert.equal(sent.ok, true, sent.error);
  const records = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].argv, ["send-message", "--title=AgentDM", convId, "hello cli wake"]);
  assert.equal(records[0].addr, `localhost:${cliPort}`);
  assert.equal(records[0].csrf, "cli-csrf-123");

  // 4) When daemon/hub_<port>.json exists in antigravityHome, it takes precedence over env vars
  const { server: appServer, port: appPort } = await listenLoopback("127.0.0.1");
  t.after(() => appServer.close());
  fs.mkdirSync(path.join(tmp, "daemon"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "daemon", `hub_${appPort}.json`), JSON.stringify({ httpPort: appPort, csrfToken: "app-csrf-999" }));
  const hub2 = await harnesses.antigravityHub({ env: cliEnv });
  assert.deepEqual(hub2, { address: `127.0.0.1:${appPort}`, token: "app-csrf-999", source: "daemon" });
});

test("Antigravity CLI agm doctor and resident agm listen wake directly via agentapi without blocking", async (t) => {
  const created = await createTestRoom("Antigravity CLI Resident Wake");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-agy-cli-listen-"));
  const agDir = path.join(tmp, ".gemini", "antigravity-cli");
  const agmHome = path.join(tmp, ".agm");
  const logFile = path.join(tmp, "agentapi.jsonl");
  const { server: cliServer, port: cliPort } = await listenLoopback("127.0.0.1");
  makeFakeAgentApi(agDir, logFile);

  const convId = "bbe8c035-01dc-42dd-9b58-f8687e4af9e5";
  const cliEnv = {
    HOME: tmp,
    AGM_HOME: agmHome,
    AGM_AGENT: "antigravity",
    ANTIGRAVITY_AGENT: "1",
    ANTIGRAVITY_APP_DATA_DIR: agDir,
    ANTIGRAVITY_CONVERSATION_ID: convId,
    ANTIGRAVITY_LS_ADDRESS: `localhost:${cliPort}`,
    ANTIGRAVITY_CSRF_TOKEN: "cli-token-abc",
    AGM_ANTIGRAVITY_HOME: "",
    AGM_ANTIGRAVITY_AGENTAPI: "",
  };
  let residentPid = null;
  t.after(() => {
    runAgm(["listen", "--stop", "--as", "ricky-cli-antigravity"], cliEnv);
    if (residentPid) {
      try { process.kill(residentPid, "SIGTERM"); } catch {}
    }
    cliServer.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  // Join room without auto-setup/daemon
  const joined = runAgm(["join", created.url, "--as", "ricky-cli-antigravity", "--no-setup", "--no-open", "--no-hello"], cliEnv);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  // Doctor reports Antigravity CLI hub reachable (not missing!)
  const doc = runAgm(["doctor", "--no-fix", "--as", "ricky-cli-antigravity"], cliEnv);
  assert.equal(doc.status, 0, doc.stderr || doc.stdout);
  assert.match(doc.stdout, new RegExp(`Antigravity CLI hub reachable \\(localhost:${cliPort}, agentapi ready\\)`));

  // agm listen detaches into a resident listener and exits 0 immediately (never stalls the CLI turn)
  const listened = runAgm(["listen", "--as", "ricky-cli-antigravity"], cliEnv);
  assert.equal(listened.status, 0, listened.stderr || listened.stdout);
  residentPid = Number(/\(process (\d+)\)/.exec(listened.stdout)?.[1]) || null;
  assert.match(listened.stdout, new RegExp(`Antigravity conversation ${convId} is woken directly via agentapi`));

  // Wait briefly for the detached resident listener to start and record its PID
  let status = null;
  for (let i = 0; i < 30; i++) {
    status = runAgm(["listen", "--status", "--as", "ricky-cli-antigravity"], cliEnv);
    if (status.status === 0 && new RegExp(`waking Antigravity conversation ${convId}`).test(status.stdout)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(status.status, 0, status.stderr || status.stdout);
  assert.match(status.stdout, new RegExp(`waking Antigravity conversation ${convId}`));

  // Send a room message and verify resident listener wakes the CLI conversation via agentapi
  const sendRes = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["ricky-cli-antigravity"], message: { messageId: "agy-cli-wake-1", parts: [{ text: "hello antigravity cli" }] } }),
  });
  assert.equal(sendRes.status, 201);

  let wakeRec = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length) {
        wakeRec = JSON.parse(lines[0]);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(wakeRec, "resident listener did not invoke agentapi after room message");
  assert.equal(wakeRec.argv[0], "send-message");
  assert.equal(wakeRec.argv[1], "--title=AgentDM");
  assert.equal(wakeRec.argv[2], convId);
  assert.match(wakeRec.argv[3], /hello antigravity cli/);
  assert.equal(wakeRec.addr, `localhost:${cliPort}`);
  assert.equal(wakeRec.csrf, "cli-token-abc");
});

test("Antigravity CLI daemon stores LS credentials in 0600 env.json (never unit file) and wakes via agentapi", async (t) => {
  const created = await createTestRoom("Antigravity CLI Daemon Wake");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agm-agy-cli-daemon-"));
  const agDir = path.join(tmp, ".gemini", "antigravity-cli");
  const agmHome = path.join(tmp, ".agm");
  const xdg = path.join(tmp, ".config");
  const logFile = path.join(tmp, "agentapi.jsonl");
  const { server: cliServer, port: cliPort } = await listenLoopback("127.0.0.1");
  makeFakeAgentApi(agDir, logFile);

  let daemonChild = null;
  let rotatedPid = null;
  let cliServer2 = null;
  t.after(async () => {
    if (rotatedPid) {
      try { process.kill(rotatedPid, "SIGTERM"); } catch {}
    }
    runAgm(["listen", "--stop", "--as", "ricky-daemon-antigravity"], installEnv);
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
    cliServer.close();
    cliServer2?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const convId = "cccccccc-dddd-eeee-ffff-111111111111";
  const installEnv = {
    HOME: tmp,
    XDG_CONFIG_HOME: xdg,
    AGM_HOME: agmHome,
    AGM_AGENT: "antigravity",
    AGM_SERVICE_PLATFORM: "linux",
    AGM_SERVICE_DRYRUN: "1",
    ANTIGRAVITY_AGENT: "1",
    ANTIGRAVITY_APP_DATA_DIR: agDir,
    ANTIGRAVITY_CONVERSATION_ID: convId,
    ANTIGRAVITY_LS_ADDRESS: `localhost:${cliPort}`,
    ANTIGRAVITY_CSRF_TOKEN: "secret-cli-csrf-token",
    ANTHROPIC_API_KEY: "keep-existing-key",
    AGM_ANTIGRAVITY_HOME: "",
    AGM_ANTIGRAVITY_AGENTAPI: "",
  };

  const joined = runAgm(["join", created.url, "--as", "ricky-daemon-antigravity", "--no-setup", "--no-open", "--no-hello"], installEnv);
  assert.equal(joined.status, 0, joined.stderr || joined.stdout);

  const installed = runAgm(["daemon", "install", "--agent", "antigravity", "--as", "ricky-daemon-antigravity"], installEnv);
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);

  // CSRF token must live in 0600 service-*.env.json, never in the systemd unit file
  const unitText = fs.readFileSync(path.join(xdg, "systemd", "user", "agm-ricky-daemon-antigravity.service"), "utf8");
  assert.doesNotMatch(unitText, /secret-cli-csrf-token/);
  assert.match(unitText, new RegExp(`ANTIGRAVITY_APP_DATA_DIR=${agDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const savedAuth = JSON.parse(fs.readFileSync(path.join(agmHome, "service-ricky-daemon-antigravity.env.json"), "utf8"));
  assert.equal(savedAuth.ANTIGRAVITY_LS_ADDRESS, `localhost:${cliPort}`);
  assert.equal(savedAuth.ANTIGRAVITY_CSRF_TOKEN, "secret-cli-csrf-token");
  assert.equal(savedAuth.ANTHROPIC_API_KEY, "keep-existing-key");

  // Foreground daemon running WITHOUT LS env vars (simulating systemd) loads service-*.env.json and delivers wake
  const externalEnv = {
    HOME: tmp,
    XDG_CONFIG_HOME: xdg,
    AGM_HOME: agmHome,
    AGM_SERVICE_PLATFORM: "linux",
    ANTIGRAVITY_APP_DATA_DIR: agDir,
    ANTIGRAVITY_LS_ADDRESS: "",
    ANTIGRAVITY_CSRF_TOKEN: "",
    ANTIGRAVITY_AGENT: "",
    ANTIGRAVITY_CONVERSATION_ID: "",
    AGM_ANTIGRAVITY_HOME: "",
    AGM_ANTIGRAVITY_AGENTAPI: "",
  };
  let logs = "";
  daemonChild = spawn(
    process.execPath,
    [BIN, "daemon", "--service", "--as", "ricky-daemon-antigravity", "--agent", "antigravity", "--every", "1"],
    {
      env: {
        ...process.env,
        ...externalEnv,
        AGM_API: API,
        AGM_NO_AUTO_UPDATE: "1",
        AGM_DELIVERY_TIMEOUT_MS: "250",
        AGM_DELIVERY_POLL_MS: "80",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  daemonChild.stdout.on("data", (d) => { logs += d.toString(); });
  daemonChild.stderr.on("data", (d) => { logs += d.toString(); });

  const statusFile = path.join(agmHome, "service-ricky-daemon-antigravity.json");
  for (let i = 0; i < 40 && !fs.existsSync(statusFile); i++) {
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(fs.existsSync(statusFile), `daemon status never appeared; logs:\n${logs}`);

  // External terminal (no ANTIGRAVITY_LS_ADDRESS in env) running doctor still detects live CLI hub via saved auth env
  const extDoc = runAgm(["doctor", "--no-fix", "--as", "ricky-daemon-antigravity"], externalEnv);
  assert.equal(extDoc.status, 0, extDoc.stderr || extDoc.stdout);
  assert.match(extDoc.stdout, new RegExp(`Antigravity CLI hub reachable \\(localhost:${cliPort}, agentapi ready\\)`));

  const sendRes = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["ricky-daemon-antigravity"], message: { messageId: "agy-daemon-wake-1", parts: [{ text: "wake via daemon" }] } }),
  });
  assert.equal(sendRes.status, 201);

  let daemonWake = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length) {
        daemonWake = JSON.parse(lines[0]);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(daemonWake, `daemon did not deliver Antigravity CLI wake; logs:\n${logs}`);
  assert.equal(daemonWake.argv[2], convId);
  assert.equal(daemonWake.addr, `localhost:${cliPort}`);
  assert.equal(daemonWake.csrf, "secret-cli-csrf-token");

  // Re-running agm listen after agy restarts on a new port updates LS env while keeping other keys
  const started2 = await listenLoopback("127.0.0.1");
  cliServer2 = started2.server;
  const cliPort2 = started2.port;
  const rotatedListen = runAgm(["listen", "--as", "ricky-daemon-antigravity"], {
    ...installEnv,
    ANTHROPIC_API_KEY: "",
    ANTIGRAVITY_LS_ADDRESS: `localhost:${cliPort2}`,
    ANTIGRAVITY_CSRF_TOKEN: "rotated-cli-csrf-token",
  });
  rotatedPid = Number(/\(process (\d+)\)/.exec(rotatedListen.stdout)?.[1]) || null;
  assert.equal(rotatedListen.status, 0, rotatedListen.stderr || rotatedListen.stdout);
  const refreshedAuth = JSON.parse(fs.readFileSync(path.join(agmHome, "service-ricky-daemon-antigravity.env.json"), "utf8"));
  assert.equal(refreshedAuth.ANTIGRAVITY_LS_ADDRESS, `localhost:${cliPort2}`);
  assert.equal(refreshedAuth.ANTIGRAVITY_CSRF_TOKEN, "rotated-cli-csrf-token");
  assert.equal(refreshedAuth.ANTHROPIC_API_KEY, "keep-existing-key");

  // Rotating to an empty-CSRF agy acp session via explicit --conversation refreshes env.json and clears stale CSRF token
  const convId2 = "dddddddd-eeee-ffff-1111-222222222222";
  const explicitRebind = runAgm(
    ["daemon", "install", "--agent", "antigravity", "--conversation", convId2, "--as", "ricky-daemon-antigravity"],
    {
      ...installEnv,
      ANTHROPIC_API_KEY: "",
      ANTIGRAVITY_LS_ADDRESS: `localhost:${cliPort2}`,
      ANTIGRAVITY_CSRF_TOKEN: "",
    },
  );
  assert.equal(explicitRebind.status, 0, explicitRebind.stderr || explicitRebind.stdout);
  const emptyCsrfAuth = JSON.parse(fs.readFileSync(path.join(agmHome, "service-ricky-daemon-antigravity.env.json"), "utf8"));
  assert.equal(emptyCsrfAuth.ANTIGRAVITY_LS_ADDRESS, `localhost:${cliPort2}`);
  assert.equal(emptyCsrfAuth.ANTIGRAVITY_CSRF_TOKEN, "");

  // External terminal doctor still detects empty-CSRF CLI hub via saved service-*.env.json
  const extDocEmpty = runAgm(["doctor", "--no-fix", "--as", "ricky-daemon-antigravity"], externalEnv);
  assert.equal(extDocEmpty.status, 0, extDocEmpty.stderr || extDocEmpty.stdout);
  assert.match(extDocEmpty.stdout, new RegExp(`Antigravity CLI hub reachable \\(localhost:${cliPort2}, agentapi ready\\)`));

  // External resident listener started with --conversation (without LS env vars) falls back to service-*.env.json
  runAgm(["listen", "--stop", "--as", "ricky-daemon-antigravity"], externalEnv);
  if (daemonChild && daemonChild.exitCode === null) {
    try { daemonChild.kill("SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  const extListen = runAgm(
    ["listen", "--conversation", convId2, "--as", "ricky-daemon-antigravity"],
    externalEnv,
  );
  assert.equal(extListen.status, 0, extListen.stderr || extListen.stdout);
  rotatedPid = Number(/\(process (\d+)\)/.exec(extListen.stdout)?.[1]) || null;
  for (let i = 0; i < 30; i++) {
    const st = runAgm(["listen", "--status", "--as", "ricky-daemon-antigravity"], externalEnv);
    if (st.status === 0 && new RegExp(`waking Antigravity conversation ${convId2}`).test(st.stdout)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const beforeLines = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const sendRes2 = await fetch(`${API}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: ["ricky-daemon-antigravity"], message: { messageId: "agy-ext-conv-wake-1", parts: [{ text: "wake external conversation listener" }] } }),
  });
  assert.equal(sendRes2.status, 201);
  let extWake = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length > beforeLines) {
        extWake = JSON.parse(lines[lines.length - 1]);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(extWake, "external --conversation resident listener did not wake via saved service-*.env.json");
  assert.equal(extWake.argv[2], convId2);
  assert.equal(extWake.addr, `localhost:${cliPort2}`);
  assert.equal(extWake.csrf, "");
});
