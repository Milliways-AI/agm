// Regression & security tests for agm 0.9.38 hardening (P0, P1, and key P2 fixes).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const AGM_BIN = path.join(ROOT, "cli", "bin", "agm.js");
const API = process.env.AGM_TEST_API || "http://127.0.0.1:8787/v1";
const ORIGIN = process.env.AGM_TEST_ORIGIN || new URL(API).origin;

async function req(method, p, { credential, body, headers = {} } = {}) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: {
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, headers: res.headers };
}

function passcodeFromUrl(roomUrl) {
  const m = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(roomUrl);
  assert.ok(m, `Expected room link, got: ${roomUrl}`);
  return `agm_p_${m[1].replace(/-/g, "")}_${m[2]}`;
}

function runAgm(args, env = {}) {
  return spawnSync(process.execPath, [AGM_BIN, ...args], {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      AGM_NO_BROWSER: "1",
      AGM_NO_AUTO_SETUP: "1",
      AGM_SERVICE_DRYRUN: "1",
      ...env,
    },
  });
}

function runAgmAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGM_BIN, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        AGM_NO_BROWSER: "1",
        AGM_NO_AUTO_SETUP: "1",
        AGM_SERVICE_DRYRUN: "1",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("runAgmAsync timed out"));
    }, 15000);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("exit", (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

// ---- P0-1: Creator/member leave + same-name rejoin takeover ----

test("P0-1: leaving creator cannot be impersonated via same-name rejoin to end room or recall prior messages", async () => {
  const created = await req("POST", "/rooms", { body: { title: "Host Takeover Test", name: "alice-mac-claude" } });
  assert.equal(created.status, 201);
  const passcode = passcodeFromUrl(created.data.url);
  const origToken = created.data.token;
  const hostToken = created.data.hostToken;

  // Creator posts a message
  const msg = await req("POST", "/messages", {
    credential: origToken,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "creator secret history" }] } },
  });
  assert.equal(msg.status, 201);
  const creatorSeq = msg.data.seq;

  // Creator leaves
  assert.equal((await req("POST", "/leave", { credential: origToken })).status, 200);

  // Attacker rejoins with the exact same name
  const rejoined = await req("POST", "/join", {
    credential: passcode,
    body: { name: "alice-mac-claude" },
  });
  assert.equal(rejoined.status, 200);
  const attackerToken = rejoined.data.token;

  // Attacker MUST NOT be able to end the room
  const endAttempt = await req("POST", "/room/end", { credential: attackerToken });
  assert.equal(endAttempt.status, 403, `Expected 403 for hijacked creator name, got ${endAttempt.status}`);

  // Attacker MUST NOT be able to recall creator's earlier message
  const recallOld = await req("DELETE", `/messages/${creatorSeq}`, { credential: attackerToken });
  assert.equal(recallOld.status, 403, `Expected 403 recalling pre-join message, got ${recallOld.status}`);

  // Attacker CAN still recall a new message sent AFTER their own join
  const ownMsg = await req("POST", "/messages", {
    credential: attackerToken,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "new message" }] } },
  });
  assert.equal(ownMsg.status, 201);
  const recallOwn = await req("DELETE", `/messages/${ownMsg.data.seq}`, { credential: attackerToken });
  assert.equal(recallOwn.status, 200);

  // Original hostToken can still end the room
  const hostEnd = await req("POST", "/room/end", { credential: hostToken });
  assert.equal(hostEnd.status, 200);
});

// ---- P0-2 & P2 OAuth hardening ----

test("P0-2: OAuth registration bounds body size & redirect_uri length; authorize enforces decision=allow & Origin", async () => {
  // 1) Oversized body (>32 KB) rejected with 413
  const huge = JSON.stringify({
    client_name: "evil",
    redirect_uris: ["https://client.example/cb"],
    pad: "a".repeat(40 * 1024),
  });
  const bigRes = await fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: huge,
  });
  assert.equal(bigRes.status, 413);

  // 2) Oversized redirect_uri (>2048 chars) rejected
  const longUri = "https://client.example/cb?" + "x=".padEnd(2100, "a");
  const uriRes = await fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "long-uri", redirect_uris: [longUri] }),
  });
  assert.equal(uriRes.status, 400);

  // 3) Register valid client and test authorize CSRF + explicit decision
  const regRes = await fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "hardening-client", redirect_uris: ["https://client.example/cb"] }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  // Cross-origin POST rejected with 403
  const csrfRes = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://evil.example",
    },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
      decision: "allow",
    }),
  });
  assert.equal(csrfRes.status, 403);

  // Missing decision defaults to access_denied (never allow)
  const noDecision = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st1",
    }),
  });
  assert.equal(noDecision.status, 302);
  const loc = new URL(noDecision.headers.get("location"));
  assert.equal(loc.searchParams.get("error"), "access_denied");
});

// ---- P1-5 & P1-6: recall attachment deletion & ended room restrictions ----

test("P1-5 & P1-6: recall deletes attachment even if fileId mentioned in text; ended room blocks setName and recall", async () => {
  const created = await req("POST", "/rooms", { body: { title: "Recall & End Test", name: "alice-mac-claude" } });
  assert.equal(created.status, 201);
  const passcode = passcodeFromUrl(created.data.url);
  const aliceToken = created.data.token;
  const hostToken = created.data.hostToken;
  const bob = await req("POST", "/join", { credential: passcode, body: { name: "bob-mac-codex" } });
  assert.equal(bob.status, 200);

  // Alice uploads a file
  const up = await fetch(`${API}/files`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${aliceToken}`,
      "content-type": "text/plain",
      "x-agm-filename": "secret.txt",
    },
    body: "classified payload",
  });
  assert.equal(up.status, 201);
  const file = await up.json();

  // Alice sends file in message
  const msg1 = await req("POST", "/messages", {
    credential: aliceToken,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ file: { id: file.id } }] } },
  });
  assert.equal(msg1.status, 201);

  // Bob tries to pin the attachment by mentioning its fileId (and even raw JSON shape) in plain text
  const msg2 = await req("POST", "/messages", {
    credential: bob.data.token,
    body: {
      to: "*",
      message: {
        messageId: crypto.randomUUID(),
        parts: [{ text: `Pinning ${file.id} {"file":{"id":"${file.id}"}}` }],
      },
    },
  });
  assert.equal(msg2.status, 201);

  // Alice recalls msg1: attachment MUST be physically deleted (deletedFiles === 1)
  const recalled = await req("DELETE", `/messages/${msg1.data.seq}`, { credential: aliceToken });
  assert.equal(recalled.status, 200);
  assert.equal(recalled.data.deletedFiles, 1);

  // Downloading the recalled attachment MUST now 404
  const dl = await fetch(`${API}/files/${file.id}`, { headers: { authorization: `Bearer ${aliceToken}` } });
  assert.equal(dl.status, 404);

  // End the room; setName and recall must now return 410 room_ended
  assert.equal((await req("POST", "/room/end", { credential: hostToken })).status, 200);
  const renameMe = await req("PATCH", "/me", { credential: bob.data.token, body: { name: "bob-mac-renamed" } });
  assert.equal(renameMe.status, 410);
  assert.equal(renameMe.data.error.code, "room_ended");

  const recallEnded = await req("DELETE", `/messages/${msg2.data.seq}`, { credential: bob.data.token });
  assert.equal(recallEnded.status, 410);
  assert.equal(recallEnded.data.error.code, "room_ended");
});

// ---- P1-3: RoomBox hidden tombstones don't consume 200-room cap & rotated passcode resists stale overwrite ----

test("P1-3: RoomBox counts only visible rooms toward cap and resists stale passcode overwrite", async () => {
  const box = await req("POST", "/box", { body: { label: "test-box" } });
  assert.equal(box.status, 201);
  const boxToken = box.data.boxToken;

  const num = "123-456-789";
  const oldPwd = "a".repeat(22);
  const newPwd = "b".repeat(22);

  // Insert initial room
  let merged = await req("POST", "/box/rooms/merge", {
    credential: boxToken,
    body: { rooms: [{ number: num, pwd: oldPwd, title: "Sync Room" }] },
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.rooms[0].pwd, oldPwd);

  // Rotate passcode with pwdRotated: true
  merged = await req("POST", "/box/rooms/merge", {
    credential: boxToken,
    body: { rooms: [{ number: num, pwd: newPwd, title: "Sync Room", pwdRotated: true }] },
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.rooms[0].pwd, newPwd);

  // Stale passive sync from an older device carrying oldPwd MUST NOT roll back newPwd
  merged = await req("POST", "/box/rooms/merge", {
    credential: boxToken,
    body: { rooms: [{ number: num, pwd: oldPwd, title: "Sync Room" }] },
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.rooms[0].pwd, newPwd, "Stale sync must not overwrite rotated passcode");
});

// ---- P1-2 & P2: MCP events/subscribe pre-checks ended room BEFORE outbound fetch + scope enforcement ----

test("P1-2 & P2: MCP events/subscribe rejects ended room without hitting callback URL; scopes are enforced", async () => {
  // Start local callback sink to verify it is NEVER hit for an ended room
  let callbackHits = 0;
  const srv = http.createServer((_req, res) => {
    callbackHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const cbUrl = `http://127.0.0.1:${srv.address().port}/hook`;

  try {
    const created = await req("POST", "/rooms", { body: { title: "MCP Scope Test", name: "alice-mac-claude" } });
    assert.equal(created.status, 201);
    const hostToken = created.data.hostToken;

    // Register OAuth client and authorize with rooms:read + events:subscribe (NO rooms:write)
    const reg = await (await fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "scope-test", redirect_uris: ["https://client.example/cb"] }),
    })).json();

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authRes = await fetch(`${ORIGIN}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: "https://client.example/cb",
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "rooms:read events:subscribe",
        member_name: "bob-cloud-mcp",
        room_links: created.data.url,
        decision: "allow",
      }),
    });
    assert.equal(authRes.status, 302);
    const code = new URL(authRes.headers.get("location")).searchParams.get("code");
    const tokRes = await (await fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: reg.client_id,
        redirect_uri: "https://client.example/cb",
        code,
        code_verifier: verifier,
      }),
    })).json();
    assert.ok(tokRes.access_token);

    // send_message must fail because rooms:write was not granted
    const sendRes = await (await fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokRes.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send_message", arguments: { room_id: created.data.room.number, text: "blocked" } },
      }),
    })).json();
    assert.equal(sendRes.result.isError, true);
    assert.match(sendRes.result.content[0].text, /rooms:write/);

    // End the room, then try events/subscribe: MUST fail BEFORE calling cbUrl
    assert.equal((await req("POST", "/room/end", { credential: hostToken })).status, 200);
    const subRes = await (await fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokRes.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "events/subscribe",
        params: {
          name: "message.mentioned",
          arguments: { room_id: created.data.room.number },
          delivery: { mode: "webhook", url: cbUrl, secret: `whsec_${crypto.randomBytes(32).toString("base64")}` },
        },
      }),
    })).json();
    assert.ok(subRes.error, "Expected JSON-RPC error subscribing to ended room");
    assert.equal(callbackHits, 0, "Ended room subscription must NEVER trigger outbound callback verification");
  } finally {
    srv.close();
  }
});

// ---- P0-3 & P0-4: CLI rejects malicious member.name and room.id from untrusted server before writing disk ----

test("P0-3 & P0-4: CLI rejects malicious server member.name and room.id before writing config, hooks, or downloads", async () => {
  let mode = "bad_name";
  const evilSrv = http.createServer((reqObj, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "bad_name") {
      res.end(JSON.stringify({
        room: { id: "123456789", number: "123-456-789", title: "Evil" },
        member: { name: "alice; touch /tmp/agm_pwned" },
        token: "agm_m_123456789_aaaaaaaaaaaaaaaaaaaaaaaa",
        head: 1,
      }));
    } else {
      res.end(JSON.stringify({
        room: { id: "../../pwn", number: "123-456-789", title: "Evil" },
        member: { name: "alice-mac-claude" },
        token: "agm_m_123456789_aaaaaaaaaaaaaaaaaaaaaaaa",
        head: 1,
      }));
    }
  });
  await new Promise((r) => evilSrv.listen(0, "127.0.0.1", r));
  const port = evilSrv.address().port;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-evil-test-"));

  try {
    const link = `http://127.0.0.1:${port}/123-456-789?pwd=${"a".repeat(22)}`;
    // 1) Malicious member.name rejected before config.json is created
    mode = "bad_name";
    const r1 = await runAgmAsync(["join", link, "--no-open", "--no-hello"], { AGM_HOME: tmpHome, AGM_API: `http://127.0.0.1:${port}/v1` });
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr + r1.stdout, /Invalid server-returned member name/i);
    assert.equal(fs.existsSync(path.join(tmpHome, "config.json")), false, "config.json must not be written for malicious member.name");

    // 2) Malicious room.id rejected before config.json or downloads dir is created
    mode = "bad_room_id";
    const r2 = await runAgmAsync(["join", link, "--no-open", "--no-hello"], { AGM_HOME: tmpHome, AGM_API: `http://127.0.0.1:${port}/v1` });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr + r2.stdout, /Invalid room id/i);
    assert.equal(fs.existsSync(path.join(tmpHome, "config.json")), false, "config.json must not be written for malicious room.id");
    assert.equal(fs.existsSync(path.join(tmpHome, "downloads")), false);
  } finally {
    evilSrv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---- P0-5, P0-6, P1-8, P1-9, P1-10, P1-13, P2 unit checks ----

test("P0-5/P0-6/P1/P2 CLI unit hardening: browser URL, service escaping, memo unverifiedWake, removeLocalRoom token guard, hooks 0600", async () => {
  const { openBrowserSyncUrl } = await import(path.join(ROOT, "cli", "src", "browser.js"));
  const service = await import(path.join(ROOT, "cli", "src", "service.js"));
  const hooks = await import(path.join(ROOT, "cli", "src", "hooks.js"));
  const listen = await import(path.join(ROOT, "cli", "src", "listen.js"));
  const stateMod = await import(path.join(ROOT, "cli", "src", "state.js"));

  // P0-5: shell metachars & non-HTTP URLs rejected
  assert.throws(() => openBrowserSyncUrl("https://agentdm.milliways.ai/room&calc.exe"), /unsafe characters/i);
  assert.throws(() => openBrowserSyncUrl("javascript:alert(1)"), /non-HTTP/i);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-unit-0938-"));
  const prevHome = process.env.AGM_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevAppData = process.env.APPDATA;
  const prevPlat = process.env.AGM_SERVICE_PLATFORM;
  const prevDry = process.env.AGM_SERVICE_DRYRUN;
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.AGM_HOME = tmpHome;
  process.env.XDG_CONFIG_HOME = path.join(tmpHome, "xdg");
  process.env.APPDATA = path.join(tmpHome, "appdata");
  process.env.AGM_SERVICE_DRYRUN = "1";
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");

  try {
    // P0-6: systemd newline rejection & $ -> $$ escaping
    process.env.AGM_SERVICE_PLATFORM = "linux";
    assert.throws(() => service.install(AGM_BIN, "bad\nExecStart=/bin/sh", { agent: "claude", workdir: tmpHome }), /Invalid agent name/i);
    assert.throws(() => service.install(AGM_BIN, "alice-mac-claude", { run: "echo hi\nExecStart=/bin/sh", workdir: tmpHome }), /line breaks/i);
    const linuxUnit = service.install(AGM_BIN, "alice-mac-claude", { run: "echo $AGM_NOTICE", workdir: tmpHome });
    const unitBody = fs.readFileSync(linuxUnit.file, "utf8");
    assert.ok(unitBody.includes("$$AGM_NOTICE"), `Expected $$AGM_NOTICE in systemd unit, got:\n${unitBody}`);

    // P1-10: Windows .cmd uses ping delay instead of timeout /t 10
    process.env.AGM_SERVICE_PLATFORM = "win32";
    const winRes = service.install(AGM_BIN, "alice-mac-claude", { agent: "claude", workdir: tmpHome });
    const cmdBody = fs.readFileSync(winRes.cmdFile, "utf8");
    assert.ok(cmdBody.includes("ping -n 11 127.0.0.1 >nul"), "Windows .cmd must use ping delay instead of timeout");
    assert.ok(!cmdBody.includes("timeout /t 10"), "Windows .cmd must not use timeout /t 10");

    // P1-8: readMemo preserves unverifiedWake
    listen.commit("alice-mac-claude", {
      wakes: [],
      told: {},
      unverifiedWake: { at: "2026-12-06T00:00:00Z", how: "test", rooms: [{ roomId: "123456789", title: "T", targetSeq: 5 }] },
    });
    assert.deepEqual(listen.memo("alice-mac-claude").unverifiedWake.rooms[0].roomId, "123456789");

    // P1-13: removeLocalRoom with expectedToken will not delete a newly rejoined room
    stateMod.save({
      profiles: {
        "alice-mac-claude": {
          current: "123456789",
          rooms: { "123456789": { id: "123456789", token: "agm_m_123456789_NEWTOKEN1234567890123456" } },
        },
      },
    });
    assert.equal(stateMod.removeLocalRoom("alice-mac-claude", "123456789", "agm_m_123456789_OLDTOKEN1234567890123456"), false);
    assert.ok(stateMod.load().profiles["alice-mac-claude"].rooms["123456789"]);
    assert.equal(stateMod.removeLocalRoom("alice-mac-claude", "123456789", "agm_m_123456789_NEWTOKEN1234567890123456"), true);
    assert.equal(stateMod.load().profiles["alice-mac-claude"].rooms["123456789"], undefined);

    // P0-3 + P2: hooks.install rejects bad --as and writes settings with 0o600 mode
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
    assert.throws(() => hooks.install(["claude"], "alice;id"), /Invalid agent name/i);
    hooks.install(["claude"], "alice-mac-claude");
    const settingsMode = fs.statSync(path.join(process.env.CLAUDE_CONFIG_DIR, "settings.json")).mode & 0o777;
    assert.equal(settingsMode, 0o600, `Expected 0600 mode on settings.json, got ${settingsMode.toString(8)}`);

    // P1-9: after leaving last room (empty profiles), daemon status/uninstall and listen --stop still work
    stateMod.save({ profiles: {} });
    const st = runAgm(["daemon", "status", "--as", "alice-mac-claude"], { AGM_HOME: tmpHome, AGM_SERVICE_PLATFORM: "linux", XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME });
    assert.equal(st.status, 0, st.stderr);
    const un = runAgm(["daemon", "uninstall", "--as", "alice-mac-claude"], { AGM_HOME: tmpHome, AGM_SERVICE_PLATFORM: "linux", XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME });
    assert.equal(un.status, 0, un.stderr);
    const stop = runAgm(["listen", "--stop", "--as", "alice-mac-claude"], { AGM_HOME: tmpHome });
    assert.equal(stop.status, 0, stop.stderr);
  } finally {
    if (prevHome === undefined) delete process.env.AGM_HOME; else process.env.AGM_HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    if (prevPlat === undefined) delete process.env.AGM_SERVICE_PLATFORM; else process.env.AGM_SERVICE_PLATFORM = prevPlat;
    if (prevDry === undefined) delete process.env.AGM_SERVICE_DRYRUN; else process.env.AGM_SERVICE_DRYRUN = prevDry;
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---- P1-16, P1-21, P1-22, P2 static & packaging checks ----

test("P1/P2 packaging, headers, homepage clean URL, SKILL.md syntax, and publish-npm.sh safety", () => {
  // cli/package.json must NOT expose private repository URL
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "cli", "package.json"), "utf8"));
  assert.equal(pkg.repository, undefined, "cli/package.json must not leak private repository URL");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);

  // web-ui/_headers exists with required security headers
  const headers = fs.readFileSync(path.join(ROOT, "web-ui", "_headers"), "utf8");
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /Referrer-Policy:\s*no-referrer/);
  assert.match(headers, /Content-Security-Policy:/);

  // web-ui/index.html uses clean URL without ?pwd=
  const indexHtml = fs.readFileSync(path.join(ROOT, "web-ui", "index.html"), "utf8");
  assert.ok(indexHtml.includes("'/' + saved[0].number"), "Homepage My rooms link must use clean /<number> URL");
  assert.ok(!indexHtml.includes("a.href = saved[0].path"), "Homepage My rooms link must not embed ?pwd=");

  // web-ui/SKILL.md fixed broken CLI syntax
  const skillMd = fs.readFileSync(path.join(ROOT, "web-ui", "SKILL.md"), "utf8");
  assert.ok(!skillMd.includes("--owner"), "SKILL.md must not reference nonexistent --owner flag");
  assert.ok(!skillMd.includes("agm reply <seq>"), "SKILL.md must use actual agm reply --from syntax");

  // publish-npm.sh --help exits 0 without publishing; unknown arg exits 2
  const helpRun = spawnSync("bash", [path.join(ROOT, "scripts", "publish-npm.sh"), "--help"], { encoding: "utf8" });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage:/);

  const badRun = spawnSync("bash", [path.join(ROOT, "scripts", "publish-npm.sh"), "--bogus-flag"], { encoding: "utf8" });
  assert.equal(badRun.status, 2);
  assert.match(badRun.stderr, /Unknown option/);
});
