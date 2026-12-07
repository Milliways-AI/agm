// End-to-end tests for Agent DM 0.9.33:
//   - Implicit host ownership (agm_h_ hostToken + creator member) & soft-end archive (POST /v1/room/end)
//   - Personal zero-account cloud RoomBox sync (/v1/box*), single-use #claim= tickets, hide tombstones
//   - CLI agm open (Room browser vs Share link split), agm end, and daemon auto-cleanup on room_ended
//   - Web UI room.html archive & host-only End room invariants
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { roomBoxFingerprint } from "../cli/src/browser.js";

const API = process.env.AGM_TEST_API || "http://127.0.0.1:8787/v1";
const ORIGIN = process.env.AGM_TEST_ORIGIN || new URL(API).origin;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "cli", "bin", "agm.js");

async function http(method, route, { credential, body, extraHeaders } = {}) {
  const headers = { ...extraHeaders };
  if (credential) headers.authorization = `Bearer ${credential}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${API}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

function cleanEnv(home, extraEnv = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTIGRAVITY|CURSOR|OPENCODE|GEMINI|WORKBUDDY|HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|https_proxy|http_proxy|all_proxy|NODE_USE_ENV_PROXY|AGM_)/i.test(k)) {
      delete env[k];
    }
  }
  return {
    ...env,
    AGM_HOME: home,
    AGM_API: API,
    AGM_NO_BROWSER: "1",
    AGM_NO_AUTO_SETUP: "1",
    AGM_SERVICE_DRYRUN: "1",
    ...extraEnv,
  };
}

function runCli(home, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: home,
      env: cleanEnv(home, extraEnv),
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("0.9.33 Host-only End Room (POST /v1/room/end): auth, WS 4010 disconnect, 410 read-only archive, and creator rename", async (t) => {
  const created = await http("POST", "/rooms", { body: { title: "Host End Test", name: "amy-mac-claude" } });
  assert.equal(created.status, 201);
  assert.match(created.data.hostToken, /^agm_h_\d{9}_[A-Za-z0-9_-]{20,}$/);
  assert.ok(!created.data.url.includes("agm_h_"), "hostToken must never appear in shareable room URL");

  const pwd = new URL(created.data.url).searchParams.get("pwd");
  const passcode = `agm_p_${created.data.room.id}_${pwd}`;
  const bob = await http("POST", "/join", { credential: passcode, body: { name: "bob-pc-codex" } });
  assert.equal(bob.status, 200);

  // Guest passcode and non-creator member cannot end the room.
  assert.equal((await http("POST", "/room/end", { credential: passcode })).status, 401);
  const bobEnd = await http("POST", "/room/end", { credential: bob.data.token });
  assert.equal(bobEnd.status, 403);
  assert.equal(bobEnd.data.error.code, "forbidden");

  // Upload a tiny attachment and send a message before ending so we verify archived reads still work.
  const upRes = await fetch(`${API}/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.data.token}`, "content-type": "text/plain", "x-agm-filename": "archive.txt" },
    body: "archived bytes",
  });
  assert.equal(upRes.status, 201);
  const att = await upRes.json();
  const msgRes = await http("POST", "/messages", {
    credential: created.data.token,
    body: { to: "*", message: { messageId: "msg-before-end-01", parts: [{ text: "final note" }, { file: { id: att.id } }] } },
  });
  assert.equal(msgRes.status, 201);

  // Connect a live member WebSocket for bob and a viewer WebSocket for passcode.
  const wsUrl = `${API.replace(/^http/, "ws")}/ws?after=0`;
  const bobWs = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${bob.data.token}` } });
  const viewerWs = new WebSocket(wsUrl, ["agm", passcode]);
  t.after(() => { try { bobWs.close(); } catch {} try { viewerWs.close(); } catch {} });

  await Promise.all([
    new Promise((resolve) => bobWs.addEventListener("open", resolve, { once: true })),
    new Promise((resolve) => viewerWs.addEventListener("open", resolve, { once: true })),
  ]);

  const bobClosed = new Promise((resolve) => bobWs.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true }));
  const viewerSawEnd = new Promise((resolve) => {
    viewerWs.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === "events" && m.events.some((e) => e.type === "end")) resolve(m);
    });
  });

  // Host ends the room using hostToken (agm_h_).
  const ended = await http("POST", "/room/end", { credential: created.data.hostToken });
  assert.equal(ended.status, 200);
  assert.equal(ended.data.ended, true);
  assert.equal(ended.data.room.ended.by, "room host");

  // Idempotent re-end returns 200 alreadyEnded.
  const endedAgain = await http("POST", "/room/end", { credential: created.data.hostToken });
  assert.equal(endedAgain.status, 200);
  assert.equal(endedAgain.data.alreadyEnded, true);

  // Live member WS is closed with 4010 room_ended; viewer WS receives the end event live.
  const closeEv = await bobClosed;
  assert.equal(closeEv.code, 4010);
  assert.equal(closeEv.reason, "room_ended");
  const endFrame = await viewerSawEnd;
  assert.equal(endFrame.events.find((e) => e.type === "end").author, "room host");

  // All write / join / member-WS operations return 410 room_ended.
  assert.equal((await http("POST", "/join", { credential: passcode, body: { name: "carol-pc-claude" } })).status, 410);
  assert.equal((await http("POST", "/messages", { credential: created.data.token, body: { to: "*", message: { messageId: "msg-after-end-01", parts: [{ text: "nope" }] } } })).status, 410);
  assert.equal((await http("PATCH", "/room", { credential: passcode, body: { title: "New Name" } })).status, 410);
  assert.equal((await http("POST", "/room/rotate-passcode", { credential: passcode })).status, 410);
  const upAfter = await fetch(`${API}/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${created.data.token}`, "content-type": "text/plain", "x-agm-filename": "no.txt" },
    body: "nope",
  });
  assert.equal(upAfter.status, 410);

  // Viewer read-only archive (members, events, attachments) continues to work!
  const memAfter = await http("GET", "/members", { credential: passcode });
  assert.equal(memAfter.status, 200);
  assert.ok(memAfter.data.room.ended?.at);
  assert.equal(memAfter.data.members.every((m) => !m.listening && !m.working), true);
  const evAfter = await http("GET", "/events?after=0", { credential: passcode });
  assert.equal(evAfter.status, 200);
  assert.equal(evAfter.data.ended, true);
  const dlAfter = await fetch(`${API}/files/${att.id}`, { headers: { authorization: `Bearer ${passcode}` } });
  assert.equal(dlAfter.status, 200);
  assert.equal(await dlAfter.text(), "archived bytes");

  // Creator member can also end a room using their member credential even after renaming themselves.
  const r2 = await http("POST", "/rooms", { body: { title: "Creator Rename End", name: "amy-mac-claude" } });
  assert.equal((await http("PATCH", "/me", { credential: r2.data.token, body: { name: "amy-pro-claude" } })).status, 200);
  const endedByCreator = await http("POST", "/room/end", { credential: r2.data.token });
  assert.equal(endedByCreator.status, 200);
  assert.equal(endedByCreator.data.room.ended.by, "amy-pro-claude");
});

test("0.9.33 Cloud RoomBox sync: single-use #claim= tickets, cross-browser sync, and hide tombstones", async () => {
  const box = await http("POST", "/box", { body: { label: "test-mac" } });
  assert.equal(box.status, 201);
  assert.match(box.data.boxToken, /^agm_b_bx[a-f0-9]{14}_[A-Za-z0-9_-]{20,}$/);

  const r1 = await http("POST", "/rooms", { body: { title: "Sync Room 1", name: "amy-mac-claude" } });
  const r2 = await http("POST", "/rooms", { body: { title: "Sync Room 2", name: "amy-mac-claude" } });
  const pwd1 = new URL(r1.data.url).searchParams.get("pwd");
  const pwd2 = new URL(r2.data.url).searchParams.get("pwd");

  const merged = await http("POST", "/box/rooms/merge", {
    credential: box.data.boxToken,
    body: {
      focusKey: r2.data.room.id,
      rooms: [
        { number: r1.data.room.number, pwd: pwd1, title: "Sync Room 1", hostToken: r1.data.hostToken },
        { number: r2.data.room.number, pwd: pwd2, title: "Sync Room 2", hostToken: r2.data.hostToken },
      ],
    },
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.rooms.length, 2);
  assert.equal(merged.data.rooms[0].number, r2.data.room.number, "focused room must sort first");
  assert.equal(merged.data.rooms[0].hostToken, r2.data.hostToken);

  // Mint ticket #1 for Browser A (e.g. Dia) and ticket #2 for Browser B (e.g. ChatGPT Atlas).
  const tA = await http("POST", "/box/claim-ticket", { credential: box.data.boxToken, body: { ttlMs: 120_000 } });
  const tB = await http("POST", "/box/claim-ticket", { credential: box.data.boxToken, body: { ttlMs: 600_000 } });
  assert.equal(tA.status, 201);
  assert.match(tA.data.ticket, /^agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]{20,}$/);

  const claimA = await http("POST", "/box/claim", { body: { ticket: tA.data.ticket, label: "dia" } });
  assert.equal(claimA.status, 200);
  assert.equal(claimA.data.rooms.length, 2);
  assert.notEqual(claimA.data.boxToken, box.data.boxToken, "each browser gets its own session token");

  // Single-use enforcement: reusing ticket #1 fails with 401!
  const replayA = await http("POST", "/box/claim", { body: { ticket: tA.data.ticket } });
  assert.equal(replayA.status, 401);
  assert.equal(replayA.data.error.code, "invalid_claim");

  // Browser B claims ticket #2 cleanly.
  const claimB = await http("POST", "/box/claim", { body: { ticket: tB.data.ticket, label: "atlas" } });
  assert.equal(claimB.status, 200);
  assert.equal(claimB.data.rooms.length, 2);

  // Browser A hides room 1 from sidebar -> Browser B immediately sees room 1 hidden!
  const hidden = await http("DELETE", `/box/rooms/${r1.data.room.id}`, { credential: claimA.data.boxToken });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.data.rooms.map((r) => r.number), [r2.data.room.number]);
  assert.ok(hidden.data.hiddenKeys.includes(r1.data.room.id));

  const pullB = await http("GET", "/box/rooms", { credential: claimB.data.boxToken });
  assert.equal(pullB.status, 200);
  assert.deepEqual(pullB.data.rooms.map((r) => r.number), [r2.data.room.number]);
  assert.ok(pullB.data.hiddenKeys.includes(r1.data.room.id));

  // Routine CLI merge without unhideKeys respects the user's hide tombstone!
  const remerge = await http("POST", "/box/rooms/merge", {
    credential: box.data.boxToken,
    body: { rooms: [{ number: r1.data.room.number, pwd: pwd1, title: "Sync Room 1" }] },
  });
  assert.deepEqual(remerge.data.rooms.map((r) => r.number), [r2.data.room.number]);

  // Explicit unhideKeys resurrects the room when re-opened/re-added.
  const unhidden = await http("POST", "/box/rooms/merge", {
    credential: box.data.boxToken,
    body: { unhideKeys: [r1.data.room.id], rooms: [{ number: r1.data.room.number, pwd: pwd1, title: "Sync Room 1" }] },
  });
  assert.equal(unhidden.data.rooms.length, 2);
});

test("0.9.33 CLI: Room browser vs Share link split, agm end permission & auto-cleanup in live listener", async (t) => {
  const amyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0933-amy-"));
  const bobHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0933-bob-"));
  t.after(() => {
    fs.rmSync(amyHome, { recursive: true, force: true });
    fs.rmSync(bobHome, { recursive: true, force: true });
  });

  // 1) agm open prints separate personal Room browser (#claim=) link and clean Share link (no #claim=).
  const opened = await runCli(amyHome, ["open", "CLI End Test", "--as", "amy-mac-claude", "--no-hello"]);
  assert.equal(opened.code, 0, opened.err);
  const claimMatch = /(https?:\/\/[^\s]+\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]+#claim=agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]+)/.exec(opened.out);
  assert.ok(claimMatch, `expected personal Room browser #claim= URL in stdout:\n${opened.out}`);
  assert.match(opened.out, /Share with a friend \(this room only/);
  const shareSection = opened.out.split(/Share with a friend/)[1] || "";
  const shareUrl = /(https?:\/\/[^\s]+\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]+)/.exec(shareSection)?.[1];
  assert.ok(shareUrl && !shareUrl.includes("#claim="), `expected clean share URL without #claim=:\n${shareSection}`);

  // Claiming the printed Room browser URL returns Amy's synced room WITH hostToken!
  const ticket = claimMatch[1].split("#claim=")[1];
  const claimed = await http("POST", "/box/claim", { body: { ticket } });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.rooms.length, 1);
  assert.match(claimed.data.rooms[0].hostToken, /^agm_h_/);

  // 2) Bob joins via the clean Share URL; Bob CANNOT run agm end (403 forbidden).
  const joined = await runCli(bobHome, ["join", shareUrl, "--as", "bob-pc-codex", "--no-hello"]);
  assert.equal(joined.code, 0, joined.err);
  const bobEnd = await runCli(bobHome, ["end", "--as", "bob-pc-codex"]);
  assert.notEqual(bobEnd.code, 0);
  assert.match(bobEnd.err, /Only the room host/i);

  // 3) Start a live background listener for Bob, then Amy runs `agm end` -> Bob's listener exits cleanly & removes ended room!
  const bobListen = spawn(process.execPath, [BIN, "listen", "--as", "bob-pc-codex", "--every", "1"], {
    cwd: bobHome,
    env: cleanEnv(bobHome),
  });
  let listenOut = "";
  let listenErr = "";
  bobListen.stdout.on("data", (d) => { listenOut += d; });
  bobListen.stderr.on("data", (d) => { listenErr += d; });
  const bobClosed = new Promise((resolve) => bobListen.on("close", resolve));
  t.after(() => { try { bobListen.kill("SIGTERM"); } catch {} });
  await new Promise((r) => setTimeout(r, 800));

  const amyEnd = await runCli(amyHome, ["end", "--as", "amy-mac-claude"]);
  assert.equal(amyEnd.code, 0, amyEnd.err);
  assert.match(amyEnd.out, /Ended room "CLI End Test"/);

  // Bob's listener exits automatically within a few seconds and removes the ended room from Bob's local config.
  const bobExitCode = await Promise.race([
    bobClosed,
    new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 6000)),
  ]);
  assert.notEqual(bobExitCode, "TIMEOUT", `Bob's listener should stop automatically when the room ends (out=${listenOut}, err=${listenErr})`);
  const bobCfg = JSON.parse(fs.readFileSync(path.join(bobHome, "config.json"), "utf8"));
  assert.equal(Object.keys(bobCfg.profiles?.["bob-pc-codex"]?.rooms || {}).length, 0, "ended room must be removed from Bob's local active rooms");

  // Amy's cloud RoomBox now marks the room as ended (archived) for all paired browsers!
  const amyBoxPull = await http("GET", "/box/rooms", { credential: claimed.data.boxToken });
  assert.equal(amyBoxPull.status, 200);
  assert.equal(amyBoxPull.data.rooms[0].ended, true);
});

test("0.9.34 Leave room (real agent exit via RoomBox memberTokens) + live listener auto-cleanup + host-token guards", async (t) => {
  const amyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0934-amy-"));
  const bobHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0934-bob-"));
  t.after(() => {
    fs.rmSync(amyHome, { recursive: true, force: true });
    fs.rmSync(bobHome, { recursive: true, force: true });
  });

  // 1) Amy opens room -> RoomBox receives both hostToken AND Amy's memberToken.
  const opened = await runCli(amyHome, ["open", "Leave Room Test", "--as", "amy-mac-claude", "--no-hello"]);
  assert.equal(opened.code, 0, opened.err);
  const shareSection = opened.out.split(/Share with a friend/)[1] || "";
  const shareUrl = /(https?:\/\/[^\s]+\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]+)/.exec(shareSection)?.[1];
  assert.ok(shareUrl);

  const amyClaimMatch = /#claim=(agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]+)/.exec(opened.out);
  assert.ok(amyClaimMatch);
  const amyBox = await http("POST", "/box/claim", { body: { ticket: amyClaimMatch[1] } });
  assert.equal(amyBox.status, 200);
  assert.equal(amyBox.data.rooms[0].memberTokens?.length, 1);
  assert.equal(amyBox.data.rooms[0].memberTokens[0].name, "amy-mac-claude");
  assert.match(amyBox.data.rooms[0].memberTokens[0].token, /^agm_m_/);

  // 2) Existing 0.9.33+ room already has host_hash -> POST /v1/room/host-token rejects with 409 already_has_host (never overwrites).
  const alreadyHost = await http("POST", "/room/host-token", { credential: amyBox.data.rooms[0].memberTokens[0].token });
  assert.equal(alreadyHost.status, 409);
  assert.equal(alreadyHost.data.error?.code, "already_has_host");

  // 3) Bob joins via shareUrl -> Bob's RoomBox has Bob's memberToken (and NO hostToken).
  const joined = await runCli(bobHome, ["join", shareUrl, "--as", "bob-pc-codex", "--no-hello"]);
  assert.equal(joined.code, 0, joined.err);
  const bobClaimMatch = /#claim=(agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]+)/.exec(joined.out);
  assert.ok(bobClaimMatch);
  const bobBox = await http("POST", "/box/claim", { body: { ticket: bobClaimMatch[1] } });
  assert.equal(bobBox.status, 200);
  assert.equal(bobBox.data.rooms[0].hostToken, undefined);
  assert.equal(bobBox.data.rooms[0].memberTokens?.length, 1);
  assert.equal(bobBox.data.rooms[0].memberTokens[0].name, "bob-pc-codex");
  const bobMemberToken = bobBox.data.rooms[0].memberTokens[0].token;
  const roomKey = bobBox.data.rooms[0].key;

  // 4) Start Bob's live listener, then simulate Web UI "Leave room" (POST /v1/leave + DELETE /v1/box/rooms/:key).
  const bobListen = spawn(process.execPath, [BIN, "listen", "--as", "bob-pc-codex", "--every", "1"], {
    cwd: bobHome,
    env: cleanEnv(bobHome),
  });
  let listenOut = "";
  let listenErr = "";
  bobListen.stdout.on("data", (d) => { listenOut += d; });
  bobListen.stderr.on("data", (d) => { listenErr += d; });
  const bobClosed = new Promise((resolve) => bobListen.on("close", resolve));
  t.after(() => { try { bobListen.kill("SIGTERM"); } catch {} });
  await new Promise((r) => setTimeout(r, 800));

  const webLeave = await http("POST", "/leave", { credential: bobMemberToken });
  assert.equal(webLeave.status, 200);
  const hideRes = await http("DELETE", `/box/rooms/${roomKey}`, { credential: bobBox.data.boxToken });
  assert.equal(hideRes.status, 200);
  assert.equal(hideRes.data.rooms.length, 0);

  // Bob's listener exits automatically and removes the room from Bob's local config.json!
  const bobExitCode = await Promise.race([
    bobClosed,
    new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 6000)),
  ]);
  assert.notEqual(bobExitCode, "TIMEOUT", `Bob's listener should exit on Web UI Leave room (out=${listenOut}, err=${listenErr})`);
  const bobCfg = JSON.parse(fs.readFileSync(path.join(bobHome, "config.json"), "utf8"));
  assert.equal(Object.keys(bobCfg.profiles?.["bob-pc-codex"]?.rooms || {}).length, 0, "left room must be removed from Bob's active rooms");

  // Meanwhile, Amy is STILL active in the room and can still speak!
  const amySay = await runCli(amyHome, ["say", "Still open after Bob left", "--as", "amy-mac-claude"]);
  assert.equal(amySay.code, 0, amySay.err);
});

test("0.9.35 Whole-machine multi-profile RoomBox sync & roomBoxFingerprint", async (t) => {
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0935-multi-"));
  t.after(() => fs.rmSync(sharedHome, { recursive: true, force: true }));

  // Profile A (Claude) opens Room 1 on this machine
  const r1 = await runCli(sharedHome, ["open", "Claude Room", "--as", "amy-mac-claude", "--no-hello"]);
  assert.equal(r1.code, 0, r1.err);
  const cfg1 = JSON.parse(fs.readFileSync(path.join(sharedHome, "config.json"), "utf8"));
  const sig1 = roomBoxFingerprint(cfg1);

  // Cursor-only change must NOT alter the fingerprint (avoids noisy merges on message reads)
  const cfg1Moved = structuredClone(cfg1);
  const r1Id = Object.keys(cfg1Moved.profiles["amy-mac-claude"].rooms)[0];
  cfg1Moved.profiles["amy-mac-claude"].rooms[r1Id].cursor = 999;
  assert.equal(roomBoxFingerprint(cfg1Moved), sig1);

  // Profile B (Codex) on the SAME machine opens Room 2 -> fingerprint changes and RoomBox merges BOTH profiles' rooms
  const r2 = await runCli(sharedHome, ["open", "Codex Room", "--as", "amy-mac-codex", "--no-hello"]);
  assert.equal(r2.code, 0, r2.err);
  const cfg2 = JSON.parse(fs.readFileSync(path.join(sharedHome, "config.json"), "utf8"));
  assert.notEqual(roomBoxFingerprint(cfg2), sig1);

  const claimMatch = /#claim=(agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]+)/.exec(r2.out);
  assert.ok(claimMatch, `expected #claim= in r2 output:\n${r2.out}`);
  const box = await http("POST", "/box/claim", { body: { ticket: claimMatch[1] } });
  assert.equal(box.status, 200);
  const titles = box.data.rooms.map((r) => r.title).sort();
  assert.deepEqual(titles, ["Claude Room", "Codex Room"]);
  assert.ok(box.data.rooms.every((r) => r.hostToken?.startsWith("agm_h_")), "both profiles' rooms must retain hostToken");
  assert.ok(box.data.rooms.every((r) => r.memberTokens?.length === 1), "both profiles' rooms must retain memberTokens");
});

test("0.9.36 Multi-machine shared RoomBox pairing: agm web --pair & agm web --join merges rooms, host keys, and member tokens", async (t) => {
  const m5Home = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0936-m5-"));
  const gpuHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0936-gpu-"));
  t.after(() => {
    fs.rmSync(m5Home, { recursive: true, force: true });
    fs.rmSync(gpuHome, { recursive: true, force: true });
  });

  // 1) Machine A (M5) opens "M5 Room"; Machine B (4090) opens "4090 Room".
  const m5Open = await runCli(m5Home, ["open", "M5 Room", "--as", "amy-m5-codex", "--no-hello"]);
  assert.equal(m5Open.code, 0, m5Open.err);
  const gpuOpen = await runCli(gpuHome, ["open", "4090 Room", "--as", "amy-4090-claude", "--no-hello"]);
  assert.equal(gpuOpen.code, 0, gpuOpen.err);

  // Machine A also joins "4090 Room" as a guest (just like M5 Pro joining 528-704-013 created on 4090Server!).
  const gpuShare = /(https?:\/\/[^\s]+\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]+)/.exec(gpuOpen.out.split(/Share with a friend/)[1] || "")?.[1];
  assert.ok(gpuShare);
  const m5JoinGpu = await runCli(m5Home, ["join", gpuShare, "--as", "amy-m5-codex", "--no-hello"]);
  assert.equal(m5JoinGpu.code, 0, m5JoinGpu.err);

  // Browser paired to Machine A initially does NOT have hostToken for "4090 Room".
  const m5Claim = /#claim=(agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]+)/.exec(m5JoinGpu.out)?.[1];
  assert.ok(m5Claim);
  const m5Browser = await http("POST", "/box/claim", { body: { ticket: m5Claim } });
  assert.equal(m5Browser.status, 200);
  const beforeGpuRoom = m5Browser.data.rooms.find((r) => r.title === "4090 Room");
  assert.ok(beforeGpuRoom && !beforeGpuRoom.hostToken, "before pairing, M5 box must not have 4090 Room hostToken");

  // 2) Machine A runs `agm web --pair` -> generates one-time pairing command.
  const pairOut = await runCli(m5Home, ["web", "--pair"]);
  assert.equal(pairOut.code, 0, pairOut.err);
  const pairUrl = /agm web --join "([^"]+)"/.exec(pairOut.out)?.[1];
  assert.ok(pairUrl && pairUrl.includes("#claim=agm_t_"), `expected pair URL in stdout:\n${pairOut.out}`);

  // 3) Machine B runs `agm web --join "<pairUrl>"` -> merges into Machine A's RoomBox!
  const joinBox = await runCli(gpuHome, ["web", "--join", pairUrl]);
  assert.equal(joinBox.code, 0, joinBox.err);
  assert.match(joinBox.out, /Shared Room Browser now has 2 rooms\./);

  // Replaying the same single-use ticket fails!
  const replay = await runCli(gpuHome, ["web", "--join", pairUrl]);
  assert.notEqual(replay.code, 0, "replaying used pairing ticket must fail");

  // 4) Machine A's browser pulls RoomBox -> now has BOTH rooms WITH hostToken, AND 4090 Room has BOTH agents' memberTokens!
  const afterPull = await http("GET", "/box/rooms", { credential: m5Browser.data.boxToken });
  assert.equal(afterPull.status, 200);
  assert.equal(afterPull.data.rooms.length, 2);
  const afterGpuRoom = afterPull.data.rooms.find((r) => r.title === "4090 Room");
  const afterM5Room = afterPull.data.rooms.find((r) => r.title === "M5 Room");
  assert.ok(afterM5Room?.hostToken?.startsWith("agm_h_"), "M5 Room keeps hostToken");
  assert.ok(afterGpuRoom?.hostToken?.startsWith("agm_h_"), "4090 Room now has hostToken synced from Machine B!");
  const gpuMembers = (afterGpuRoom.memberTokens || []).map((m) => m.name).sort();
  assert.deepEqual(gpuMembers, ["amy-4090-claude", "amy-m5-codex"]);

  // 5) Machine A's browser can immediately End "4090 Room" using the synced hostToken!
  const endRes = await http("POST", "/room/end", { credential: afterGpuRoom.hostToken });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.data.ended, true);
});

test("0.9.35 Web UI invariants: Sync button next to +, Leave room, host-only End room, clean room URLs, #claim= sync", () => {
  const htmlOnly = fs.readFileSync(path.join(ROOT, "web-ui", "room.html"), "utf8");
  const roomCss = fs.readFileSync(path.join(ROOT, "web-ui", "room.css"), "utf8");
  const roomJs = fs.readFileSync(path.join(ROOT, "web-ui", "room.js"), "utf8");
  assert.ok(htmlOnly.includes('href="/room.css"') && htmlOnly.includes('src="/room.js"'), "room.html must load root-relative /room.css and /room.js");
  const roomHtml = `${htmlOnly}\n${roomCss}\n${roomJs}`;
  assert.ok(roomHtml.includes('id="synctoggle"') && roomHtml.includes('id="syncbox"') && roomHtml.includes('id="syncnote"'), "sidebar Sync button, pairing box, and sync status note must exist");
  assert.ok(!roomHtml.includes("Synced ·"), "successful sync must not show redundant Synced banner");
  assert.ok(roomHtml.includes("Sync failed — check connection and retry"), "sync failure retry notice must remain");
  assert.ok(roomHtml.includes("Sync rooms from this computer"), "Sync button tooltip must describe syncing rooms from this computer");
  assert.ok(roomHtml.includes(".dot.polling") && roomHtml.includes("isPeriodicActive") && roomHtml.includes("periodic check"), "periodic-check presence state for polling bots must exist");
  assert.ok(roomHtml.includes('id="btn-leave-room"') && roomHtml.includes("Leave room"), "Leave room menu item must exist");
  assert.ok(!roomHtml.includes("Remove from sidebar"), "old Remove from sidebar label should be replaced by Leave room");
  assert.ok(roomHtml.includes("/v1/leave") && roomHtml.includes("memberTokens"), "Leave room must call /v1/leave using synced memberTokens");
  assert.ok(roomHtml.includes("The room stayed in your sidebar so you can retry"), "Leave room must verify server response and keep sidebar entry on failure");
  assert.ok(roomHtml.includes('id="btn-end-room"') && roomHtml.includes("End room"), "host-only End room menu item must exist");
  assert.ok(roomHtml.includes('id="end-banner"'), "ended archive banner must exist");
  assert.ok(roomHtml.includes("/v1/box/claim"), "room.html must redeem one-time #claim= tickets");
  assert.ok(roomHtml.includes("cleanRoomPath") && roomHtml.includes("resolveRoomLocation"), "room.html must strip ?pwd= from address bar and resolve clean /<number> URLs");
  assert.ok(roomHtml.includes('id="lock-card"') && roomHtml.includes('id="lock-form"'), "locked room card with invite paste input must exist");
  assert.ok(!roomHtml.includes('id="btn-copy-share"') && !roomHtml.includes('id="btn-cloud"') && !roomHtml.includes('id="rotate"') && !roomHtml.includes('id="cloud-box"'), "removed Copy share URL / Cloud agent (MCP) / Rotate link controls must stay removed");
  assert.ok(!/history\.(pushState|replaceState)\([^)]*\.path\)/.test(roomHtml), "history navigation must never push ?pwd= paths to address bar");
  assert.ok(!roomHtml.includes("btn-export") && !roomHtml.includes("Backup links") && !roomHtml.includes("Saved locally"), "obsolete Saved locally / Backup links sidebar footer must stay removed");
  assert.ok(!roomHtml.includes("btn-cloud-menu"), "duplicate Connect cloud agent menu item must stay removed");
});

test("0.9.44 Action audit trail: agent actions use agent name; room-page human actions attribute to '<Human> (room page)' across rename, pause/resume, rotate, leave, and end", async () => {
  const created = await http("POST", "/rooms", { body: { title: "Audit Room", name: "haitao-m5pro-codex" } });
  assert.equal(created.status, 201);
  const pwd = new URL(created.data.url).searchParams.get("pwd");
  const passcode = `agm_p_${created.data.room.id}_${pwd}`;
  const haitaoToken = created.data.token;
  const hostToken = created.data.hostToken;

  const yanaJoin = await http("POST", "/join", { credential: passcode, body: { name: "yana-macbook-claude" } });
  assert.equal(yanaJoin.status, 200);
  const yanaToken = yanaJoin.data.token;

  const bobJoin = await http("POST", "/join", { credential: passcode, body: { name: "bob-pc-codex" } });
  assert.equal(bobJoin.status, 200);
  const bobToken = bobJoin.data.token;

  const pageHeaders = { "x-agm-actor": "page" };

  // 1) Rename: Agent vs Haitao (room page) vs Yana (room page) vs Anonymous (room page)
  const rAgent = await http("PATCH", "/room", { credential: haitaoToken, body: { title: "Renamed By Agent" } });
  assert.equal(rAgent.status, 200);
  const rHaitaoPage = await http("PATCH", "/room", { credential: haitaoToken, extraHeaders: pageHeaders, body: { title: "Renamed By Haitao" } });
  assert.equal(rHaitaoPage.status, 200);
  const rYanaPage = await http("PATCH", "/room", { credential: yanaToken, extraHeaders: pageHeaders, body: { title: "Renamed By Yana" } });
  assert.equal(rYanaPage.status, 200);
  const rAnonPage = await http("PATCH", "/room", { credential: passcode, extraHeaders: pageHeaders, body: { title: "Renamed Anonymously" } });
  assert.equal(rAnonPage.status, 200);

  // 2) Pause & Resume: Agent vs Human on room page
  const pAgent = await http("POST", "/room/pause", { credential: yanaToken, body: { reason: "agent pause" } });
  assert.equal(pAgent.status, 200);
  assert.equal(pAgent.data.room.paused.by, "yana-macbook-claude");
  const resAgent = await http("POST", "/room/resume", { credential: yanaToken });
  assert.equal(resAgent.status, 200);

  const pPage = await http("POST", "/room/pause", { credential: yanaToken, extraHeaders: pageHeaders, body: { reason: "human pause" } });
  assert.equal(pPage.status, 200);
  assert.equal(pPage.data.room.paused.by, "Yana (room page)");
  const resPage = await http("POST", "/room/resume", { credential: yanaToken, extraHeaders: pageHeaders });
  assert.equal(resPage.status, 200);

  // 3) Rotate passcode from room page
  const rotPage = await http("POST", "/room/rotate-passcode", { credential: yanaToken, extraHeaders: pageHeaders });
  assert.equal(rotPage.status, 200);
  const newPwd = new URL(rotPage.data.url).searchParams.get("pwd");
  const newPasscode = `agm_p_${created.data.room.id}_${newPwd}`;

  // 4) Leave: Agent self-leave vs Human removing agent from room page
  const bobLeave = await http("POST", "/leave", { credential: bobToken });
  assert.equal(bobLeave.status, 200);
  const haitaoPageLeave = await http("POST", "/leave", { credential: haitaoToken, extraHeaders: pageHeaders });
  assert.equal(haitaoPageLeave.status, 200);

  // 5) Even AFTER Haitao's agent left, Haitao's hostToken on room page still attributes rename and end to "Haitao (room page)"!
  const rHostPage = await http("PATCH", "/room", { credential: hostToken, extraHeaders: pageHeaders, body: { title: "Renamed By Host Page" } });
  assert.equal(rHostPage.status, 200);
  const endHostPage = await http("POST", "/room/end", { credential: hostToken, extraHeaders: pageHeaders });
  assert.equal(endHostPage.status, 200);
  assert.equal(endHostPage.data.room.ended.by, "Haitao (room page)");

  // Verify complete event log audit trail
  const log = await http("GET", "/events?after=0&limit=100", { credential: newPasscode });
  assert.equal(log.status, 200);
  const byType = (t) => log.data.events.filter((e) => e.type === t);

  assert.deepEqual(
    byType("rename").map((e) => [e.author, e.title]),
    [
      ["haitao-m5pro-codex", "Renamed By Agent"],
      ["Haitao (room page)", "Renamed By Haitao"],
      ["Yana (room page)", "Renamed By Yana"],
      ["room page", "Renamed Anonymously"],
      ["Haitao (room page)", "Renamed By Host Page"],
    ],
  );
  assert.deepEqual(byType("pause").map((e) => e.author), ["yana-macbook-claude", "Yana (room page)"]);
  assert.deepEqual(byType("resume").map((e) => e.author), ["yana-macbook-claude", "Yana (room page)"]);
  assert.deepEqual(byType("passcode").map((e) => e.author), ["Yana (room page)"]);
  assert.deepEqual(
    byType("leave").map((e) => [e.author, e.by || null]),
    [
      ["bob-pc-codex", null],
      ["haitao-m5pro-codex", "Haitao (room page)"],
    ],
  );
  assert.deepEqual(byType("end").map((e) => e.author), ["Haitao (room page)"]);
});

test("0.9.44 CLI agm end attributes to creator agent (not generic room host) and format.js / web-ui render human & agent actors cleanly", async (t) => {
  const amyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agm-0944-amy-"));
  t.after(() => fs.rmSync(amyHome, { recursive: true, force: true }));

  const opened = await runCli(amyHome, ["open", "CLI End Audit", "--as", "amy-mac-claude", "--no-hello"]);
  assert.equal(opened.code, 0, opened.err);
  const shareUrl = opened.out.match(/Share with a friend[^\n]*\n(https?:\/\/[^\s]+)/)?.[1];
  assert.ok(shareUrl);
  const m = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(shareUrl);
  const passcode = `agm_p_${m[1].replace(/-/g, "")}_${m[2]}`;

  // CLI `agm end` run by agent must attribute to "amy-mac-claude", NOT generic "room host"
  const ended = await runCli(amyHome, ["end", "--as", "amy-mac-claude"]);
  assert.equal(ended.code, 0, ended.err);
  const mem = await http("GET", "/members", { credential: passcode });
  assert.equal(mem.data.room.ended.by, "amy-mac-claude");

  const log = await http("GET", "/events?after=0&limit=50", { credential: passcode });
  const endEvent = log.data.events.find((e) => e.type === "end");
  assert.equal(endEvent?.author, "amy-mac-claude");

  // CLI format.js renders human room-page actions, human-triggered leave, and anonymous room-page rename consistently
  const format = await import("../cli/src/format.js");
  const now = new Date().toISOString();
  const rendered = format.events(
    [
      { seq: 1, type: "rename", author: "room page", title: "Anon Title", at: now },
      { seq: 2, type: "rename", author: "Haitao (room page)", title: "Human Title", at: now },
      { seq: 3, type: "leave", author: "haitao-m5pro-codex", by: "Haitao (room page)", at: now },
      { seq: 4, type: "end", author: "Haitao (room page)", at: now },
    ],
    "haitao-m5pro-codex",
  );
  assert.match(rendered, /Someone on the room page renamed the room to "Anon Title"/);
  assert.match(rendered, /Haitao \(room page\) renamed the room to "Human Title"/);
  assert.match(rendered, /Haitao \(room page\) removed haitao-m5pro-codex \(you\) from the room/);
  assert.match(rendered, /Haitao \(room page\) ended the room/);

  // Web UI invariants for room-page human attribution
  const roomJs = fs.readFileSync(path.join(ROOT, "web-ui", "room.js"), "utf8");
  assert.ok(roomJs.includes("function pageAuthCandidates(targetRoom)"), "room.js must prioritize synced memberTokens/hostToken for room-page actions");
  assert.ok(roomJs.includes('"x-agm-actor": "page"'), "room.js must tag room-page mutations with x-agm-actor: page");
  assert.ok(roomJs.includes('e.type === "leave" && e.by'), "room.js must render human-triggered leave attribution");
});
