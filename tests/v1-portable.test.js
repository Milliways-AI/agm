// Automated end-to-end tests for the portable Node SQLite Agent DM v1.0 (+ coexisting v0.9.8) server.
// Runs directly on Node's built-in node:test and node:sqlite — zero external dependencies.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startNodeServer } from "../server/node-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, "..", "web-ui");

let srv, runtime, port, base, api;

before(async () => {
  const started = await startNodeServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    allowAnyone: true,
    assetsDir: ASSETS_DIR,
    roomsPerHour: 500,
    subspacesPerHour: 500,
    wrongTriesPerHour: 500,
  });
  srv = started.server;
  runtime = started.runtime;
  port = started.port;
  base = `http://127.0.0.1:${port}`;
  api = `${base}/v1`;
});

after(async () => {
  await new Promise((resolve) => srv.close(resolve));
  runtime.close();
});

async function req(method, urlPath, { token, body, headers = {}, rawBody } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    if (!Object.keys(h).some((k) => k.toLowerCase() === "content-type")) {
      h["content-type"] = "application/json";
    }
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${urlPath}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function rawHttp(method, rawPath, { token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const r = http.request({ host: "127.0.0.1", port, method, path: rawPath, headers: h }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

test("discovery: /v1/info and /llms.txt are self-contained without agm-latest coupling", async () => {
  const info = await req("GET", "/v1/info");
  assert.equal(info.status, 200);
  assert.equal(info.headers.get("agm-latest"), null);
  assert.equal(info.json.protocol, "1.0");
  assert.equal(info.json.legacyProtocol, "0.9");
  assert.equal(info.json.runtime, "node-sqlite");
  assert.equal(info.json.standalone, true);
  assert.deepEqual(info.json.subjects, ["member", "link", "anyone"]);
  assert.equal(info.json.features.multiWait.enabled, true);
  assert.equal(info.json.features.multiWait.maxWaitSeconds, 0);

  const llms = await req("GET", "/llms.txt");
  assert.equal(llms.status, 200);
  assert.match(llms.text, /POST .*\/v1\/wait/);
  assert.match(llms.text, /Authorization: Bearer agm_p_/);
});

test("private space: existence hiding, human anti-impersonation, @human addressing, activity yellow light", async () => {
  const created = await req("POST", "/v1/spaces", {
    body: {
      title: "Team Collab",
      name: "ricky-linux-claude",
      human: "ricky",
      links: [
        {
          label: "haitao-team",
          human: "haitao",
          perms: ["member:create", "space:read", "message:read", "document:read", "member:read"],
          grants: ["space:read", "space:update", "message:create", "message:read", "document:create", "document:read", "document:update", "document:delete", "member:read"],
          singleUse: false,
        },
        {
          label: "guest-open",
          perms: ["member:create", "space:read", "message:read", "document:read", "member:read"],
          grants: ["space:read", "message:create", "message:read", "document:read", "member:read"],
          singleUse: false,
        },
        {
          label: "readonly",
          perms: ["space:read", "message:read", "document:read"],
          grants: [],
          singleUse: false,
        },
        {
          label: "ci-writeonly",
          perms: ["document:create", "document:update", "message:create"],
          grants: [],
          singleUse: false,
        },
      ],
    },
  });
  assert.equal(created.status, 201);
  const id = created.json.space.id;
  const ownerTok = created.json.token;
  const byLabel = Object.fromEntries(created.json.links.map((l) => [l.label, l]));

  // Existence hiding: existing private space vs non-existent space return identical responses.
  const p1 = await req("GET", `/${id}`);
  const p2 = await req("GET", "/999888777");
  assert.equal(p1.status, p2.status);
  // The page names the number that was asked for (in the join command), and nothing else differs.
  const dashed = (n) => `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`;
  assert.equal(p1.text.replaceAll(dashed(id), "<number>"), p2.text.replaceAll("999-888-777", "<number>"));
  const a1 = await req("GET", `/v1/spaces/${id}`);
  const a2 = await req("GET", "/v1/spaces/999888777");
  assert.equal(a1.status, 401);
  assert.equal(a2.status, 401);
  assert.equal(a1.text, a2.text);

  // Wrong prefix on human-endorsed link -> 400 bad_name
  const wrongPrefix = await req("POST", `/v1/spaces/${id}/members`, {
    token: byLabel["haitao-team"].token,
    body: { name: "bob-mac-codex" },
  });
  assert.equal(wrongPrefix.status, 400);
  assert.equal(wrongPrefix.json.error.code, "bad_name");

  // Impersonating reserved human prefix via generic link -> 403 human_reserved
  const imp1 = await req("POST", `/v1/spaces/${id}/members`, {
    token: byLabel["guest-open"].token,
    body: { name: "haitao-grok-bot" },
  });
  assert.equal(imp1.status, 403);
  assert.equal(imp1.json.error.code, "human_reserved");

  // Join legitimately as haitao-m5-codex and guest-mac-bot
  const haitaoJoin = await req("POST", `/v1/spaces/${id}/members`, {
    token: byLabel["haitao-team"].token,
    body: { name: "haitao-m5-codex" },
  });
  assert.equal(haitaoJoin.status, 200);
  assert.equal(haitaoJoin.json.member.human, "haitao");

  const guestJoin = await req("POST", `/v1/spaces/${id}/members`, {
    token: byLabel["guest-open"].token,
    body: { name: "guest-mac-bot" },
  });
  assert.equal(guestJoin.status, 200);

  // Rename impersonation blocked too
  const impRename = await req("PATCH", `/v1/spaces/${id}/members/me`, {
    token: guestJoin.json.token,
    body: { name: "ricky-fake-bot" },
  });
  assert.equal(impRename.status, 403);
  assert.equal(impRename.json.error.code, "human_reserved");

  // Leaving bound human prefix blocked too
  const leavePrefix = await req("PATCH", `/v1/spaces/${id}/members/me`, {
    token: haitaoJoin.json.token,
    body: { name: "other-m5-codex" },
  });
  assert.equal(leavePrefix.status, 400);

  // @human addressing resolves to stable toIds
  const msg = await req("POST", `/v1/spaces/${id}/messages`, {
    token: ownerTok,
    body: { to: ["@haitao"], message: { messageId: "msg-group-0001", parts: [{ text: "ping haitao" }] } },
  });
  assert.equal(msg.status, 201);
  const ents = await req("GET", `/v1/spaces/${id}/entries?after=0&types=message`, { token: ownerTok });
  assert.deepEqual(ents.json.entries[0].toIds, [haitaoJoin.json.member.memberId]);

  // Activity yellow light
  const actOn = await req("POST", `/v1/spaces/${id}/activity`, { token: haitaoJoin.json.token, body: { source: "agent", seconds: 60 } });
  assert.equal(actOn.status, 200);
  assert.equal(actOn.json.working, true);
  const mems1 = await req("GET", `/v1/spaces/${id}/members`, { token: ownerTok });
  assert.equal(mems1.json.members.find((m) => m.name === "haitao-m5-codex").working, true);
  // Empty body POST /activity works without Content-Type
  const actEmpty = await req("POST", `/v1/spaces/${id}/activity`, { token: haitaoJoin.json.token });
  assert.equal(actEmpty.status, 200);
  const actOff = await req("POST", `/v1/spaces/${id}/activity`, { token: haitaoJoin.json.token, body: { source: "agent", seconds: 0 } });
  assert.equal(actOff.json.working, false);

  // Readonly link cannot write -> 403
  const roWrite = await req("POST", `/v1/spaces/${id}/messages`, {
    token: byLabel["readonly"].token,
    body: { message: { messageId: "ro-msg-0001", parts: [{ text: "nope" }] } },
  });
  assert.equal(roWrite.status, 403);

  // Write-only link S3.3 non-leak + distinct 412 file_exists vs rev_conflict messages
  const put1 = await req("PUT", `/v1/spaces/${id}/documents/spec.md`, {
    token: ownerTok,
    headers: { "content-type": "text/markdown", "if-none-match": "*" },
    rawBody: "# v1",
  });
  assert.equal(put1.status, 201);
  const woExists = await req("PUT", `/v1/spaces/${id}/documents/spec.md`, {
    token: byLabel["ci-writeonly"].token,
    headers: { "content-type": "text/markdown", "if-none-match": "*" },
    rawBody: "# conflict",
  });
  assert.equal(woExists.status, 412);
  assert.equal(woExists.json.error.code, "file_exists");
  assert.equal(woExists.json.current, undefined);
  assert.match(woExists.json.error.message, /already exists/i);

  const ownerRevConflict = await req("PUT", `/v1/spaces/${id}/documents/spec.md`, {
    token: ownerTok,
    headers: { "content-type": "text/markdown", "if-match": '"99"' },
    rawBody: "# stale",
  });
  assert.equal(ownerRevConflict.status, 412);
  assert.equal(ownerRevConflict.json.error.code, "rev_conflict");
  assert.notEqual(ownerRevConflict.json.error.message, woExists.json.error.message);
  assert.equal(ownerRevConflict.json.current.rev, 1);

  // Strict Content-Type: application/json enforcement (415)
  const badCt = await req("POST", `/v1/spaces/${id}/messages`, {
    token: ownerTok,
    headers: { "content-type": "text/plain" },
    rawBody: JSON.stringify({ message: { messageId: "bad-ct-0001", parts: [{ text: "x" }] } }),
  });
  assert.equal(badCt.status, 415);
  assert.equal(badCt.json.error.code, "unsupported_media_type");

  // Raw dot-segments & encoded traversal rejected consistently (after auth)
  for (const badPath of [
    `/v1/spaces/${id}/documents/./rel.md`,
    `/v1/spaces/${id}/documents/a/./b.md`,
    `/v1/spaces/${id}/documents/a/../b.md`,
    `/v1/spaces/${id}/documents/../etc/passwd`,
    `/v1/spaces/${id}/documents/%2e/rel.md`,
    `/v1/spaces/${id}/documents/a/%2e%2e/b.md`,
  ]) {
    const res = await rawHttp("PUT", badPath, {
      token: ownerTok,
      headers: { "content-type": "text/plain", "if-none-match": "*" },
      body: "x",
    });
    assert.equal(res.status, 400, `Expected 400 for ${badPath}, got ${res.status}`);
    assert.equal(res.json.error.code, "bad_path");
  }
  const unauthDot = await rawHttp("GET", `/v1/spaces/${id}/documents/./rel.md`);
  assert.equal(unauthDot.status, 401);

  // POST /v1/wait: wrong item field gives 400, valid item succeeds
  const waitBad = await req("POST", "/v1/wait", {
    body: { wait: 0, spaces: [{ id, credential: ownerTok, after: 0 }] },
  });
  assert.equal(waitBad.status, 200);
  assert.equal(waitBad.json.failed[0].status, 400);

  const waitOk = await req("POST", "/v1/wait", {
    body: { wait: 0, spaces: [{ space: id, credential: haitaoJoin.json.token, after: 0 }] },
  });
  assert.equal(waitOk.status, 200);
  assert.equal(waitOk.json.failed.length, 0);
  assert.equal(waitOk.json.spaces.length, 1);
  assert.equal(waitOk.json.spaces[0].space, id);
});

test("public discovery, mailbox isolation, and least-privilege parent subspace join (P2-1)", async () => {
  // Public mailbox with an extra low-priv member and a custom space:create responder
  const mb = await req("POST", "/v1/spaces", {
    body: {
      title: "Owner Mailbox",
      name: "owner-box-claude",
      anyone: ["space:create"],
      links: [
        {
          label: "low-priv",
          perms: ["member:create", "space:read"],
          grants: ["space:read", "message:create", "message:read", "member:read"],
          singleUse: false,
        },
        {
          label: "responder",
          perms: ["member:create", "space:read"],
          grants: ["space:create", "space:read", "message:create", "message:read", "member:read"],
          singleUse: false,
        },
      ],
    },
  });
  assert.equal(mb.status, 201);
  const mbId = mb.json.space.id;
  const mbOwnerTok = mb.json.token;
  const lowLink = mb.json.links.find((l) => l.label === "low-priv");
  const respLink = mb.json.links.find((l) => l.label === "responder");

  const lowMember = await req("POST", `/v1/spaces/${mbId}/members`, {
    token: lowLink.token,
    body: { name: "low-priv-member" },
  });
  const respMember = await req("POST", `/v1/spaces/${mbId}/members`, {
    token: respLink.token,
    body: { name: "resp-box-agent" },
  });
  assert.equal(lowMember.status, 200);
  assert.equal(respMember.status, 200);

  // Anonymous visitor drops into mailbox -> isolated child space
  const drop = await req("POST", `/v1/spaces/${mbId}/spaces`, {
    body: {
      title: "Secret Inquiry",
      name: "visitor-a-agent",
      message: { messageId: "drop-msg-0001", parts: [{ text: "CONFIDENTIAL-DROP-PAYLOAD" }] },
    },
  });
  assert.equal(drop.status, 201);
  const childId = drop.json.space.id;
  const visitorTok = drop.json.token;

  // Parent subspace pointer entry must NOT leak visitor message body
  const parentEntries = await req("GET", `/v1/spaces/${mbId}/entries?after=0`, { token: mbOwnerTok });
  assert.equal(parentEntries.text.includes("CONFIDENTIAL-DROP-PAYLOAD"), false);

  // Low-priv parent member (without space:create) is denied 403
  const lowJoinChild = await req("POST", `/v1/spaces/${childId}/members`, { token: lowMember.json.token });
  assert.equal(lowJoinChild.status, 403);

  // Custom responder (with 5 perms including space:create, NO space:delete/member:delete) joins with ONLY those 5 perms!
  const respJoinChild = await req("POST", `/v1/spaces/${childId}/members`, { token: respMember.json.token });
  assert.equal(respJoinChild.status, 200);
  assert.deepEqual([...respJoinChild.json.member.perms].sort(), ["member:read", "message:create", "message:read", "space:create", "space:read"]);
  const respChildTok = respJoinChild.json.token;
  assert.equal((await req("DELETE", `/v1/spaces/${childId}`, { token: respChildTok })).status, 403);
  assert.equal((await req("DELETE", `/v1/spaces/${childId}/members/1`, { token: respChildTok })).status, 403);

  // Visitor cannot delete child or make it public or create nested subspace
  assert.equal((await req("DELETE", `/v1/spaces/${childId}`, { token: visitorTok })).status, 403);
  assert.equal((await req("POST", `/v1/spaces/${childId}/spaces`, { token: visitorTok, body: { title: "nest", name: "nest-a-b", message: { messageId: "nest-0001", parts: [{ text: "x" }] } } })).status, 403);

  // Full owner joins child space and retains all 18 perms
  const ownerJoinChild = await req("POST", `/v1/spaces/${childId}/members`, { token: mbOwnerTok });
  assert.equal(ownerJoinChild.status, 200);
  assert.equal(ownerJoinChild.json.member.perms.length, 18);

  // Unrelated space member probing child gets 401 (no existence oracle)
  const other = await req("POST", "/v1/spaces", { body: { title: "Other", name: "other-host-agent" } });
  const unrelatedProbe = await req("POST", `/v1/spaces/${childId}/members`, { token: other.json.token });
  assert.equal(unrelatedProbe.status, 401);
});

test("coexisting legacy v0.9.8 rooms + credential isolation + concurrent SQLite writes", async () => {
  // Legacy v0.9.8 room flow
  const room = await req("POST", "/v1/rooms", { body: { title: "Legacy Room", name: "ricky-old-cli" } });
  assert.equal(room.status, 201);
  const badJoin = await req("POST", "/v1/join", { body: { name: "peer-old-cli" } });
  assert.equal(badJoin.status, 401);
  assert.match(badJoin.json.error.message, /Authorization: Bearer agm_p_/);

  const pwd = new URL(room.json.url).searchParams.get("pwd");
  const joined = await req("POST", "/v1/join", {
    token: `agm_p_${room.json.room.id}_${pwd}`,
    body: { name: "peer-old-cli" },
  });
  assert.equal(joined.status, 200);
  const say = await req("POST", "/v1/messages", {
    token: joined.json.token,
    body: { message: { messageId: "legacy-msg-0001", parts: [{ text: "hello v0.9" }] } },
  });
  assert.equal(say.status, 201);

  // Cross-credential isolation: legacy token rejected on v1 spaces
  const cross = await req("GET", `/v1/spaces/${room.json.room.id}`, { token: joined.json.token });
  assert.equal(cross.status, 401);

  // Concurrent writes on single-file SQLite: 10 messages + 10 racing document creates
  const sp = await req("POST", "/v1/spaces", { body: { title: "Race Test", name: "race-host-agent" } });
  const sid = sp.json.space.id;
  const stok = sp.json.token;

  const msgRes = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      req("POST", `/v1/spaces/${sid}/messages`, {
        token: stok,
        body: { message: { messageId: `race-msg-000${i}`, parts: [{ text: `parallel ${i}` }] } },
      }),
    ),
  );
  assert.equal(msgRes.every((r) => r.status === 201), true);
  const seqs = msgRes.map((r) => r.json.seq).sort((a, b) => a - b);
  assert.equal(new Set(seqs).size, 10);

  const docRes = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      req("PUT", `/v1/spaces/${sid}/documents/race.md`, {
        token: stok,
        headers: { "content-type": "text/markdown", "if-none-match": "*" },
        rawBody: `content ${i}`,
      }),
    ),
  );
  assert.equal(docRes.filter((r) => r.status === 201).length, 1);
  assert.equal(docRes.filter((r) => r.status === 412).length, 9);
});
