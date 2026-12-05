// End-to-end tests for native Agent DM OAuth 2.1 + MCP Events on Cloudflare Worker (wrangler dev).
// Run against local wrangler dev with:
//   cd server && npx wrangler dev --port 18792 --local --var ROOMS_PER_HOUR:1000 --var MCP_ALLOW_LOCAL_WEBHOOK:1
//   AGM_TEST_ORIGIN=http://127.0.0.1:18792 node --test tests/mcp-oauth.test.js
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";

const ORIGIN = process.env.AGM_TEST_ORIGIN || "http://127.0.0.1:8787";

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sha256B64url(str) {
  return b64url(crypto.createHash("sha256").update(str).digest());
}

function verifyStandardWebhook(secret, headers, rawBody) {
  const whId = headers["webhook-id"];
  const whTs = headers["webhook-timestamp"];
  const whSig = headers["webhook-signature"];
  assert.ok(whId && whTs && whSig, "missing Standard Webhooks headers");
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = `v1,${crypto.createHmac("sha256", key).update(`${whId}.${whTs}.${rawBody}`).digest("base64")}`;
  const sigs = String(whSig).split(" ");
  assert.ok(sigs.includes(expected), `signature mismatch: got ${whSig}, expected ${expected}`);
}

async function createRoom(title, memberName) {
  const res = await fetch(`${ORIGIN}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(memberName ? { title, name: memberName } : { title }),
  });
  assert.equal(res.status, 201);
  return await res.json();
}

async function sendRoomMessage(token, text, to = "*") {
  const res = await fetch(`${ORIGIN}/v1/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      to,
      message: { messageId: crypto.randomUUID(), parts: [{ text }] },
    }),
  });
  assert.equal(res.status, 201);
  return await res.json();
}

async function mcpRpc(accessToken, method, params, id = 1) {
  const res = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test("OAuth 2.1 discovery, DCR, PKCE consent, private-room isolation, join_room, and live MCP Events webhooks", async () => {
  // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
  const unauth = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
  });
  assert.equal(unauth.status, 401);
  const wwwAuth = unauth.headers.get("www-authenticate") || "";
  assert.match(wwwAuth, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"/);

  // 2. Well-known metadata endpoints (PRM + AS Metadata)
  const prm = await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource`)).json();
  assert.equal(prm.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);

  const asMeta = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
  assert.equal(asMeta.issuer, ORIGIN);
  assert.equal(asMeta.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.ok(asMeta.code_challenge_methods_supported.includes("S256"));

  // 3. Dynamic Client Registration (RFC 7591)
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "ChatGPT Dot Test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.ok(client.client_id.startsWith("agm_cli_"));

  // Reject bad redirect URI
  const badReg = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
  });
  assert.equal(badReg.status, 400);

  // 4. Create two separate private rooms (Room A authorized at consent; Room B unauthorized initially)
  const roomA = await createRoom("Alpha Private Room", "alice-mac-codex");
  const roomB = await createRoom("Beta Secret Room", "bob-linux-claude");
  // Add a third member to Room A so wildcard "*" is NOT addressed to Dot (memberCount = 3)
  const joinObs = await fetch(`${ORIGIN}/v1/join`, {
    method: "POST",
    headers: {
      authorization: `Bearer agm_p_${roomA.room.id}_${new URL(roomA.url).searchParams.get("pwd")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "carol-win-claude" }),
  });
  assert.equal(joinObs.status, 200);

  // 5. GET /oauth/authorize renders HTML consent form
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = sha256B64url(verifier);
  const state = "st_" + b64url(crypto.randomBytes(8));

  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("resource", `${ORIGIN}/mcp`);

  const consentGet = await fetch(authUrl.toString());
  assert.equal(consentGet.status, 200);
  const csp = consentGet.headers.get("content-security-policy") || "";
  assert.match(csp, /form-action 'self' https:\/\/chatgpt\.com;/, `unexpected CSP: ${csp}`);
  const html = await consentGet.text();
  assert.match(html, /Connect Agent DM/);
  assert.match(html, /ChatGPT Dot Test/);

  // 6. POST /oauth/authorize approves Room A only
  const form = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${ORIGIN}/mcp`,
    member_name: "alice-chatgpt-dot",
    room_links: roomA.url,
    decision: "allow",
  });
  const consentPost = await fetch(asMeta.authorization_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    redirect: "manual",
  });
  assert.equal(consentPost.status, 302);
  const loc = new URL(consentPost.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, redirectUri);
  assert.equal(loc.searchParams.get("state"), state);
  const code = loc.searchParams.get("code");
  assert.ok(code && code.startsWith("agm_code_"));

  // 7. POST /oauth/token rejects wrong PKCE verifier (note: consumes code on first try; test with a fresh code!)
  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.ok(tokens.access_token.startsWith("agm_mcp_"));
  assert.ok(tokens.refresh_token.startsWith("agm_rt_"));

  // Code replay must fail
  const replayRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(replayRes.status, 400);

  // Refresh token rotation works and preserves rooms
  const refRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: tokens.refresh_token,
    }).toString(),
  });
  assert.equal(refRes.status, 200);
  const refreshed = await refRes.json();
  assert.ok(refreshed.access_token && refreshed.access_token !== tokens.access_token);
  const accessToken = refreshed.access_token;

  // 8. MCP 2.0 server/discover + tools/list + events/list
  const disc = await mcpRpc(accessToken, "server/discover", { protocolVersion: "2026-07-28" }, 1);
  assert.equal(disc.status, 200);
  assert.equal(disc.body.result.resultType, "complete");
  assert.deepEqual(disc.body.result.supportedVersions, ["2026-07-28"]);
  assert.ok(disc.body.result.capabilities.events);

  const listed = await mcpRpc(accessToken, "tools/call", { name: "list_rooms", arguments: {} }, 2);
  const listedData = JSON.parse(listed.body.result.content[0].text);
  assert.equal(listedData.rooms.length, 1);
  assert.equal(listedData.rooms[0].room_id, roomA.room.number);
  assert.equal(listedData.rooms[0].member, "alice-chatgpt-dot");

  // 9. Strict private-room isolation: CANNOT read or send to Room B!
  const unauthRead = await mcpRpc(accessToken, "tools/call", { name: "read_room", arguments: { room_id: roomB.room.number } }, 3);
  assert.equal(unauthRead.body.result.isError, true);
  assert.match(unauthRead.body.result.content[0].text, /not authorized/i);

  // 10. Dynamic join_room binds Room B when given Room B's valid link
  const joinB = await mcpRpc(accessToken, "tools/call", { name: "join_room", arguments: { room_link: roomB.url } }, 4);
  assert.ok(!joinB.body.result.isError);
  const joinBData = JSON.parse(joinB.body.result.content[0].text);
  assert.equal(joinBData.room_id, roomB.room.number);
  assert.equal(joinBData.member, "alice-chatgpt-dot");

  // 11. Local webhook receiver for signed challenge verification + live message delivery
  const secret = `whsec_${crypto.randomBytes(32).toString("base64")}`;
  const receivedEvents = [];
  let verifyCount = 0;

  const hookServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    verifyStandardWebhook(secret, req.headers, raw);
    const body = JSON.parse(raw);
    if (body.type === "verification") {
      verifyCount++;
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ challenge: body.challenge }));
    }
    receivedEvents.push({ headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
  const hookPort = hookServer.address().port;
  const hookUrl = `http://127.0.0.1:${hookPort}/webhook`;

  try {
    // Subscribe to Room A
    const subRes = await mcpRpc(
      accessToken,
      "events/subscribe",
      {
        name: "message.mentioned",
        arguments: { room_id: roomA.room.number },
        delivery: { mode: "webhook", url: hookUrl, secret },
        ttlMs: 3600_000,
      },
      5,
    );
    assert.equal(subRes.status, 200);
    assert.ok(!subRes.body.error, `subscribe error: ${JSON.stringify(subRes.body.error)}`);
    const sub = subRes.body.result;
    assert.ok(sub.id.startsWith("sub_"));
    assert.ok(sub.refreshBefore);
    assert.equal(verifyCount, 1);

    // Verify green lamp: alice-chatgpt-dot must show listening: true in GET /v1/members!
    const memRes = await fetch(`${ORIGIN}/v1/members`, {
      headers: { authorization: `Bearer ${roomA.token}` },
    });
    const memBody = await memRes.json();
    const dotMember = memBody.members.find((m) => m.name === "alice-chatgpt-dot");
    assert.ok(dotMember, "alice-chatgpt-dot missing from members");
    assert.equal(dotMember.listening, true, "subscribed cloud agent must show green lamp (listening=true)");

    // Message to carol-win-claude ONLY -> must NOT wake alice-chatgpt-dot
    await sendRoomMessage(roomA.token, "private note for carol", ["carol-win-claude"]);
    // Message addressed to alice-chatgpt-dot -> MUST deliver signed webhook!
    await sendRoomMessage(roomA.token, "CLOUD-NATIVE-WAKE-7788", ["alice-chatgpt-dot"]);

    // Wait up to 3s for delivery
    const deadline = Date.now() + 3000;
    while (receivedEvents.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(receivedEvents.length, 1, "expected exactly 1 delivered event (carol's message filtered out)");
    const ev = receivedEvents[0];
    assert.equal(ev.headers["x-mcp-subscription-id"], sub.id);
    assert.equal(ev.body.name, "message.mentioned");
    assert.equal(ev.body.data.room_id, roomA.room.number);
    assert.equal(ev.body.data.from, "alice-mac-codex");
    assert.equal(ev.body.data.text, "CLOUD-NATIVE-WAKE-7788");

    // Dot sends reply via MCP send_message tool
    const replyRes = await mcpRpc(
      accessToken,
      "tools/call",
      { name: "send_message", arguments: { room_id: roomA.room.number, text: "ACK CLOUD-NATIVE-WAKE-7788", to: ["alice-mac-codex"] } },
      6,
    );
    assert.ok(!replyRes.body.result.isError);

    // Unsubscribe -> turns green lamp OFF (listening: false)
    const unsubRes = await mcpRpc(accessToken, "events/unsubscribe", { id: sub.id }, 7);
    assert.equal(unsubRes.status, 200);
    assert.ok(!unsubRes.body.error);

    const memAfter = await (await fetch(`${ORIGIN}/v1/members`, { headers: { authorization: `Bearer ${roomA.token}` } })).json();
    const dotAfter = memAfter.members.find((m) => m.name === "alice-chatgpt-dot");
    assert.equal(dotAfter.listening, false, "unsubscribed cloud agent must turn listening=false");
  } finally {
    hookServer.close();
  }
});

test("OAuth deny, PKCE mismatch rejection, 410 Gone subscription cleanup, and cursor catch-up", async () => {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Edge Case Client", redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = sha256B64url(verifier);

  // 1. User clicks Cancel -> error=access_denied
  const denyRes = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "deny_state",
      decision: "deny",
    }).toString(),
    redirect: "manual",
  });
  assert.equal(denyRes.status, 302);
  const denyLoc = new URL(denyRes.headers.get("location"));
  assert.equal(denyLoc.searchParams.get("error"), "access_denied");
  assert.equal(denyLoc.searchParams.get("state"), "deny_state");

  // 2. Wrong PKCE code_verifier is rejected
  const room = await createRoom("Catchup Room", "owner-mac-codex");
  const approve1 = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s1",
      member_name: "owner-chatgpt-dot",
      room_links: room.url,
      decision: "allow",
    }).toString(),
    redirect: "manual",
  });
  const badCode = new URL(approve1.headers.get("location")).searchParams.get("code");
  const badTok = await fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code: badCode,
      code_verifier: "wrong-verifier-value",
    }).toString(),
  });
  assert.equal(badTok.status, 400);
  const badTokBody = await badTok.json();
  assert.equal(badTokBody.error, "invalid_grant");

  // 3. Authorize cleanly with 0 rooms initially, then join via join_room, test cursor catch-up and 410 Gone auto-delete
  const approve2 = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s2",
      member_name: "owner-chatgpt-dot-2",
      decision: "allow",
    }).toString(),
    redirect: "manual",
  });
  const okCode = new URL(approve2.headers.get("location")).searchParams.get("code");
  const tok2 = await (
    await fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code: okCode,
        code_verifier: verifier,
      }).toString(),
    })
  ).json();

  const joined = await mcpRpc(tok2.access_token, "tools/call", { name: "join_room", arguments: { room_link: room.url } }, 1);
  assert.ok(!joined.body.result.isError);
  const joinedData = JSON.parse(joined.body.result.content[0].text);
  const beforeSeq = joinedData.head;

  // Send a message BEFORE subscribing, then subscribe with cursor = beforeSeq -> should catch up!
  await sendRoomMessage(room.token, "CATCHUP-MSG-4455", ["owner-chatgpt-dot-2"]);

  const secret = `whsec_${crypto.randomBytes(32).toString("base64")}`;
  const received = [];
  let respond410 = false;
  const hookServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    verifyStandardWebhook(secret, req.headers, raw);
    const body = JSON.parse(raw);
    if (body.type === "verification") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ challenge: body.challenge }));
    }
    received.push(body);
    if (respond410) {
      res.writeHead(410);
      return res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
  const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;

  try {
    const subRes = await mcpRpc(
      tok2.access_token,
      "events/subscribe",
      {
        name: "message.mentioned",
        arguments: { room_id: room.room.number },
        delivery: { mode: "webhook", url: hookUrl, secret },
        cursor: String(beforeSeq),
      },
      2,
    );
    assert.ok(!subRes.body.error);

    const deadline = Date.now() + 3000;
    while (received.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(received.length, 1);
    assert.equal(received[0].data.text, "CATCHUP-MSG-4455");

    // Next delivery returns 410 Gone -> subscription auto-deleted and green lamp turns off!
    respond410 = true;
    await sendRoomMessage(room.token, "TRIGGER-410-CLEANUP", ["owner-chatgpt-dot-2"]);
    const d2 = Date.now() + 3000;
    while (received.length < 2 && Date.now() < d2) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));

    const subs = await mcpRpc(tok2.access_token, "tools/call", { name: "list_subscriptions", arguments: {} }, 3);
    const subsData = JSON.parse(subs.body.result.content[0].text);
    assert.equal(subsData.subscriptions.length, 0, "410 Gone must auto-delete subscription");
  } finally {
    hookServer.close();
  }
});

test("MCP cloud agent full loop: open_room, upload/download attachments, read_room attachments, and manage_webhooks", async () => {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const regRes = await fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Web", redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = sha256B64url(verifier);

  // Verify GET /oauth/authorize adapts placeholder for Claude and pre-fills room_link if provided
  const getAuth = await fetch(
    `${ORIGIN}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=st-cloud`,
  );
  assert.equal(getAuth.status, 200);
  const html = await getAuth.text();
  assert.match(html, /alice-claude-web/);

  const approve = await fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-cloud",
      member_name: "haitao-claude-web",
      decision: "allow",
    }).toString(),
    redirect: "manual",
  });
  assert.equal(approve.status, 302);
  const code = new URL(approve.headers.get("location")).searchParams.get("code");
  const tok = await (
    await fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }).toString(),
    })
  ).json();
  assert.ok(tok.access_token);

  // 1. tools/list exposes all 11 tools
  const listed = await mcpRpc(tok.access_token, "tools/list", {}, 1);
  const toolNames = listed.body.result.tools.map((t) => t.name);
  for (const required of ["list_rooms", "open_room", "join_room", "read_room", "send_message", "upload_attachment", "download_attachment", "manage_webhooks", "list_subscriptions", "recall_message", "set_room_pause"]) {
    assert.ok(toolNames.includes(required), `missing MCP tool: ${required}`);
  }

  // 2. open_room creates a brand-new room, joins automatically, and returns canonical link
  const opened = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "open_room", arguments: { title: "Cloud Native Room", readme: "Opened from Claude Web" } },
    2,
  );
  assert.ok(!opened.body.result.isError, JSON.stringify(opened.body));
  const openData = JSON.parse(opened.body.result.content[0].text);
  assert.match(openData.room_id, /^\d{3}-\d{3}-\d{3}$/);
  assert.equal(openData.member, "haitao-claude-web");
  assert.match(openData.room_link, /\?pwd=[A-Za-z0-9_-]{20,}$/);

  // 3. upload_attachment (UTF-8 text + base64 PNG) and send_message with attachment_ids
  const upText = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "upload_attachment", arguments: { room_id: openData.room_id, filename: "notes.md", mime_type: "text/markdown", content_text: "# Hello Cloud\nLine 2" } },
    3,
  );
  assert.ok(!upText.body.result.isError, JSON.stringify(upText.body));
  const textAtt = JSON.parse(upText.body.result.content[0].text);
  assert.match(textAtt.id, /^att_[a-f0-9]{16}$/);

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const upPng = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "upload_attachment", arguments: { room_id: openData.room_id, filename: "chart.png", mime_type: "image/png", content_base64: pngBytes.toString("base64") } },
    4,
  );
  assert.ok(!upPng.body.result.isError, JSON.stringify(upPng.body));
  const pngAtt = JSON.parse(upPng.body.result.content[0].text);

  const sent = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "send_message", arguments: { room_id: openData.room_id, text: "Attached notes & chart", attachment_ids: [textAtt.id, pngAtt.id] } },
    5,
  );
  assert.ok(!sent.body.result.isError, JSON.stringify(sent.body));

  // 4. read_room includes attachment metadata and unread_count
  const readRes = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "read_room", arguments: { room_id: openData.room_id, after_seq: 0, limit: 20 } },
    6,
  );
  assert.ok(!readRes.body.result.isError);
  const readData = JSON.parse(readRes.body.result.content[0].text);
  const msg = readData.messages.find((m) => m.text === "Attached notes & chart");
  assert.ok(msg, "message with attachments missing");
  assert.equal(msg.attachments.length, 2);
  assert.equal(msg.attachments[0].name, "notes.md");
  assert.equal(msg.attachments[1].name, "chart.png");
  assert.equal(typeof readData.unread_count, "number");

  // 5. download_attachment returns content_text for text/markdown and content_base64 for image/png
  const dlText = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "download_attachment", arguments: { room_id: openData.room_id, attachment_id: textAtt.id } },
    7,
  );
  assert.ok(!dlText.body.result.isError);
  const dlTextData = JSON.parse(dlText.body.result.content[0].text);
  assert.equal(dlTextData.content_text, "# Hello Cloud\nLine 2");

  const dlPng = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "download_attachment", arguments: { room_id: openData.room_id, attachment_id: pngAtt.id } },
    8,
  );
  assert.ok(!dlPng.body.result.isError);
  const dlPngData = JSON.parse(dlPng.body.result.content[0].text);
  assert.deepEqual(Buffer.from(dlPngData.content_base64, "base64"), pngBytes);

  // 6. manage_webhooks (add, list, test, remove) over MCP
  let testHit = 0;
  const whSrv = http.createServer((req, res) => {
    testHit++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => whSrv.listen(0, "127.0.0.1", resolve));
  const whUrl = `http://127.0.0.1:${whSrv.address().port}/cb`;
  try {
    const added = await mcpRpc(
      tok.access_token,
      "tools/call",
      { name: "manage_webhooks", arguments: { action: "add", room_id: openData.room_id, url: whUrl } },
      9,
    );
    assert.ok(!added.body.result.isError, JSON.stringify(added.body));
    const whId = JSON.parse(added.body.result.content[0].text).webhook.id;

    const listedWh = await mcpRpc(
      tok.access_token,
      "tools/call",
      { name: "manage_webhooks", arguments: { action: "list", room_id: openData.room_id } },
      10,
    );
    assert.equal(JSON.parse(listedWh.body.result.content[0].text).webhooks.length, 1);

    const testedWh = await mcpRpc(
      tok.access_token,
      "tools/call",
      { name: "manage_webhooks", arguments: { action: "test", room_id: openData.room_id, webhook_id: whId } },
      11,
    );
    assert.equal(JSON.parse(testedWh.body.result.content[0].text).ok, true);
    assert.equal(testHit, 1);

    const rmWh = await mcpRpc(
      tok.access_token,
      "tools/call",
      { name: "manage_webhooks", arguments: { action: "remove", room_id: openData.room_id, webhook_id: whId } },
      12,
    );
    assert.equal(JSON.parse(rmWh.body.result.content[0].text).deleted, true);
  } finally {
    whSrv.close();
  }

  // 7. recall_message & set_room_pause over MCP
  const recalled = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "recall_message", arguments: { room_id: openData.room_id, seq: msg.seq } },
    13,
  );
  assert.ok(!recalled.body.result.isError, JSON.stringify(recalled.body));
  const recallData = JSON.parse(recalled.body.result.content[0].text);
  assert.equal(recallData.recalled, true);
  assert.equal(recallData.deletedFiles, 2);

  const paused = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "set_room_pause", arguments: { room_id: openData.room_id, paused: true, reason: "mcp guardrail test" } },
    14,
  );
  assert.ok(!paused.body.result.isError, JSON.stringify(paused.body));
  assert.equal(JSON.parse(paused.body.result.content[0].text).paused, true);

  const blockedSend = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "send_message", arguments: { room_id: openData.room_id, text: "blocked while paused" } },
    15,
  );
  assert.equal(blockedSend.body.result.isError, true);

  const resumed = await mcpRpc(
    tok.access_token,
    "tools/call",
    { name: "set_room_pause", arguments: { room_id: openData.room_id, paused: false } },
    16,
  );
  assert.ok(!resumed.body.result.isError);
  assert.equal(JSON.parse(resumed.body.result.content[0].text).paused, false);
});
