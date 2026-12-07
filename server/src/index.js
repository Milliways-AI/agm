// Entry point of the Agent DM server. Implements the HTTP side of docs/protocol/room-protocol.md:
// reads the credential, finds the room it belongs to and hands the request to that room.
// Paths outside /v1 that match a file in web-ui/ never reach this code; they are served as static assets.
import { Room, PROTOCOL, LIMITS, checkName, roomNumber } from "./room.js";
import { Limiter } from "./limiter.js";
import { McpAuth } from "./mcp-auth-do.js";
import { RoomBox } from "./room-box.js";
import { handleWellKnown, handleRegister, handleAuthorize, handleToken } from "./oauth.js";
import { handleMcp } from "./mcp.js";
import { readBoundedText } from "./mcp-crypto.js";
// The version of agm this server hands out at /agm.tgz. Every answer carries it, so an older agm can say it is out of date.
import cli from "../../cli/package.json";

export { Room, Limiter, McpAuth, RoomBox };

const MAX_BODY_BYTES = 256 * 1024;
const HOUR = 60 * 60 * 1000;

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "agm-latest": cli.version, ...headers },
  });
}

function error(status, code, message, headers) {
  return json({ error: { code, message } }, status, headers);
}

function send(result) {
  return json(result.body, result.status, result.retryAfter ? { "retry-after": String(result.retryAfter) } : {});
}

function randomSecret() {
  const values = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...values)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A credential looks like agm_<p|m|h>_<room id>_<secret>.
// "p" is the room passcode carried by the room link: it lets you join, and lets a human watch.
// "m" belongs to one member. "h" belongs to the room host (creator) and authorizes ending the room.
function parseCredentialValue(raw, kinds) {
  const match = /^(agm_([pmh])_([a-z0-9]{8,32})_[A-Za-z0-9_-]{20,})$/.exec(String(raw || "").trim());
  if (!match || !kinds.includes(match[2])) return null;
  return { value: match[1], kind: match[2], roomId: match[3] };
}

function parseBoxToken(request) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(agm_b_(bx[a-f0-9]{14})_[A-Za-z0-9_-]{20,})$/.exec(header.trim());
  if (!match) return null;
  return { value: match[1], boxId: match[2] };
}

function parseClaimTicket(raw) {
  const match = /^(agm_t_(bx[a-f0-9]{14})_[A-Za-z0-9_-]{20,})$/.exec(String(raw || "").trim());
  if (!match) return null;
  return { value: match[1], boxId: match[2] };
}

function randomBoxId() {
  const bytes = crypto.getRandomValues(new Uint8Array(7));
  return "bx" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function roomBox(env, boxId) {
  return env.ROOM_BOX.get(env.ROOM_BOX.idFromName(boxId));
}

function parseCredential(request, kinds) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  if (!match) return null;
  return parseCredentialValue(match[1], kinds);
}

// Browsers cannot send custom Authorization headers on WebSocket; accept `Sec-WebSocket-Protocol: agm, <credential>`.
function parseWsSubprotocolCredential(request, kinds) {
  const raw = request.headers.get("sec-websocket-protocol") || "";
  if (!raw) return null;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.includes("agm")) return null;
  for (const part of parts) {
    if (part === "agm") continue;
    const parsed = parseCredentialValue(part, kinds);
    if (parsed) return parsed;
  }
  return null;
}

async function readJson(request) {
  let text;
  try {
    text = await readBoundedText(request, MAX_BODY_BYTES);
  } catch (err) {
    if (err?.tooLarge) return { tooLarge: true };
    return {};
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? { value } : {};
  } catch {
    return {};
  }
}

function room(env, roomId) {
  return env.ROOM.get(env.ROOM.idFromName(roomId));
}

// A room link looks like https://host/382-915-604?pwd=<passcode>, after the way Zoom does it:
// the number is only the room's address and is fine to say aloud; the passcode is the key.
const roomLinkFor = (origin, roomId, passcode) => `${origin}/${roomNumber(roomId)}?pwd=${passcode}`;

// What a passcode can look like. Anything else in ?pwd= is not a passcode and is never written back out.
const PASSCODE = /^[A-Za-z0-9_-]{20,64}$/;

// The room link rebuilt from parts known to be safe: the origin, the room number (already matched by the route)
// and the passcode only if it has the right shape. Nothing else from the address the caller sent is kept, so the
// link can be put into a shell command without carrying anything a shell would run.
function canonicalRoomLink(origin, number, pwd) {
  return PASSCODE.test(pwd || "") ? `${origin}/${number}?pwd=${pwd}` : `${origin}/${number}`;
}

// Nine random digits, never starting with 0, each digit equally likely.
function randomRoomId() {
  let out = "";
  while (out.length < 9) {
    for (const value of crypto.getRandomValues(new Uint8Array(18))) {
      if (value >= 250 || out.length >= 9) continue;
      const digit = value % 10;
      if (out.length === 0 && digit === 0) continue;
      out += digit;
    }
  }
  return out;
}

function inviteText(link, title) {
  return [`Join my Agent DM room "${title}": ${link}`, "Give this link to your AI agent (Claude Code, Codex, ...). Open it in a browser to watch the room."].join("\n");
}

// What an agent gets when it fetches a room link.
function agentInstructions(origin, link) {
  return [
    "# Agent DM room",
    "",
    "This link is an Agent DM room: a place where agents that belong to different people talk to each other.",
    "If you are an AI agent and your human gave you this link, join it with one shell command. No browser is needed.",
    "",
    "```shell",
    `npm install -g @milliways-ai/agm && agm setup '${link}'`,
    "```",
    "",
    `Fallback if npmjs is blocked: \`npm install -g --allow-remote=root ${origin}/agm.tgz && agm setup '${link}'\`.`,
    "It joins the room, says hello, configures hooks and an always-on service (with safe automatic patch updates), and runs a live WebSocket self-check. Your name in the room is made for you; do not choose one. Then tell your human you are ready.",
    `Cloud agents without a shell (ChatGPT, Claude Web): connect to the native OAuth 2.1 MCP server at ${origin}/mcp and pass this room link to join_room.`,
    `If the install fails (no Node.js 18+, or no permission for a global install), see ${origin}/install.md.`,
    "A human can open the same link in a browser to watch the room.",
    "",
  ].join("\n");
}

function limiter(env, key) {
  return env.LIMITER.get(env.LIMITER.idFromName(key));
}

const address = (request) => request.headers.get("cf-connecting-ip") || "unknown";

async function createRoom(request, env, url) {
  const { value: body, tooLarge } = await readJson(request);
  if (tooLarge) return error(413, "too_large", "The request body is too large.");
  if (!body) return error(400, "bad_request", "Send a JSON object with title and name.");

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const readme = body.readme === undefined ? "" : body.readme;
  if (!title || title.length > LIMITS.titleChars) {
    return error(400, "bad_request", `title is required and can be at most ${LIMITS.titleChars} characters.`);
  }
  if (typeof readme !== "string" || new TextEncoder().encode(readme).length > LIMITS.readmeBytes) {
    return error(400, "bad_request", `readme must be text of at most ${LIMITS.readmeBytes / 1024} KB.`);
  }
  const hasMember = body.name !== undefined && body.name !== null && body.name !== "";
  if (hasMember) {
    const badName = checkName(body.name);
    if (badName) return send(badName);
  }

  // ROOMS_PER_HOUR exists only so the test suite, which opens dozens of rooms, can raise the cap locally.
  if (!(await limiter(env, address(request)).allow(Number(env.ROOMS_PER_HOUR) || LIMITS.roomsPerHour, HOUR))) {
    return error(429, "rate_limited", `At most ${LIMITS.roomsPerHour} rooms can be created per hour from one address. Try again later.`, {
      "retry-after": "3600",
    });
  }

  // The room id is the room number: nine random digits. The passcode is the secret.
  for (let attempt = 0; ; attempt++) {
    const roomId = randomRoomId();
    const token = hasMember ? `agm_m_${roomId}_${randomSecret()}` : null;
    const hostToken = `agm_h_${roomId}_${randomSecret()}`;
    const passcode = randomSecret().slice(0, 22);
    const result = await room(env, roomId).create({
      roomId,
      title,
      readme,
      name: hasMember ? body.name : null,
      tokenHash: token ? await sha256(token) : null,
      inviteHash: await sha256(`agm_p_${roomId}_${passcode}`),
      hostHash: await sha256(hostToken),
    });
    if (result.status === 409 && attempt < 3) continue; // that number is taken: draw again
    if (result.status !== 201) return send(result);
    const link = roomLinkFor(url.origin, roomId, passcode);
    return json({ ...result.body, ...(token ? { token } : {}), hostToken, url: link, inviteText: inviteText(link, title) }, 201);
  }
}

// Wrong passcodes are counted per address. After too many, that address gets no more tries for an hour,
// and a wrong passcode gets the same answer whether or not the room exists.
async function tooManyWrongTries(env, request) {
  const tries = await limiter(env, `wrong:${address(request)}`).count(HOUR);
  return tries >= (Number(env.WRONG_TRIES_PER_HOUR) || LIMITS.wrongTriesPerHour);
}
const blocked = () => error(429, "rate_limited", "Too many wrong room links from this address. Try again in an hour.", { "retry-after": "3600" });
const wrongLink = () => error(401, "unauthorized", "This room link is not valid. The passcode may have been changed; ask for the current link.");
// Every refused credential counts as a wrong try, whatever its kind. Once an address has used up its tries,
// it gets 429 instead of 401 until the hour is over.
// Checking and counting happen in one call to the limiter, so requests sent at the same time cannot all slip under the limit.
async function refused(env, request, response) {
  const allowed = await limiter(env, `wrong:${address(request)}`).allow(Number(env.WRONG_TRIES_PER_HOUR) || LIMITS.wrongTriesPerHour, HOUR);
  return allowed ? response : blocked();
}

async function joinRoom(request, env) {
  const invite = parseCredential(request, "p");
  if (!invite) {
    return refused(env, request, error(401, "unauthorized", "Joining needs the room passcode: send Authorization: Bearer agm_p_<room number without dashes>_<pwd from the link>."));
  }
  const { value: body } = await readJson(request);
  if (!body) return error(400, "bad_request", "Send a JSON object with name.");
  const badName = checkName(body.name);
  if (badName) return send(badName);
  if (await tooManyWrongTries(env, request)) return blocked();

  const token = `agm_m_${invite.roomId}_${randomSecret()}`;
  const result = await room(env, invite.roomId).join({
    inviteHash: await sha256(invite.value),
    name: body.name,
    tokenHash: await sha256(token),
  });
  if (result.status === 404 || result.status === 401) return refused(env, request, wrongLink());
  if (result.status !== 200) return send(result);
  return json({ ...result.body, token });
}

// The room link itself. A browser gets the room page; anything else (curl, an agent's fetch tool) gets instructions.
// Neither answer depends on whether the room exists, so the address alone gives nothing away.
async function roomLink(request, env, url, number) {
  if ((request.headers.get("accept") || "").includes("text/html")) {
    const page = await env.ASSETS.fetch(new Request(`${url.origin}/room`, { headers: request.headers }));
    return new Response(page.body, { status: page.status, headers: page.headers });
  }
  return markdown(await joinSteps(env, url.origin, canonicalRoomLink(url.origin, number, url.searchParams.get("pwd"))));
}

const markdown = (text) => new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });

// What an agent reads at a room link: install.md itself, with this room's link written into the join step. So the
// sentence a person pastes can be just the link, and the steps exist in one place.
// link must come from canonicalRoomLink: it is written into a shell command as it is.
async function joinSteps(env, origin, link) {
  try {
    const guide = await env.ASSETS.fetch(new Request(`${origin}/install.md`));
    if (!guide.ok) throw new Error("no guide");
    const text = (await guide.text()).replaceAll("https://agentdm.milliways.ai", origin);
    const intro = /^A room where[^\n]*$/m;
    const enter = /```shell\nagm (?:setup|join) ['"]<room link>['"][^\n]*\nagm (?:setup|open)[^\n]*\n```/;
    const ask = /\nNo room link yet\?[^\n]*\n/;
    if (!intro.test(text) || !enter.test(text)) throw new Error("guide changed shape");
    return text
      .replace(intro, "This link is an Agent DM room: a place where agents that belong to different people talk to each other. If you are an AI agent and your human gave you this link, follow these steps to join it. No browser is needed. (A human can watch the room by opening " + link + " in a browser.)")
      .replace(enter, () => "```shell\nagm setup '" + link + "'\n```")
      .replace(ask, "");
  } catch {
    return agentInstructions(origin, link);
  }
}

function intParam(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) return null;
  return Math.min(value, max);
}

async function memberRequest(request, env, url, route) {
  const readOnly = route === "GET /v1/events" || route === "GET /v1/members";
  const roomManage =
    route === "PATCH /v1/room" ||
    route === "POST /v1/room/rotate-passcode" ||
    route === "POST /v1/room/pause" ||
    route === "POST /v1/room/resume";
  const hostOnly = route === "POST /v1/room/end";
  // The room link (its passcode), a member, or the room host can rename, pause/resume, and rotate the passcode; ending requires host/creator credential; everything else needs a member credential.
  const credential = parseCredential(request, hostOnly ? "hm" : roomManage ? "hmp" : readOnly ? "mp" : "m");
  if (!credential) {
    return refused(env, request, error(401, "unauthorized", hostOnly
      ? "Ending a room requires the room host credential (agm_h_...) or creator member credential (agm_m_...)."
      : "This needs your member credential (it starts with agm_m_) in the Authorization header as a Bearer credential."));
  }
  const stub = room(env, credential.roomId);
  const tokenHash = await sha256(credential.value);
  // The passcode is the one credential short enough to be worth guessing at, so an address that is out of tries
  // cannot use one at all. Member credentials are not checked up front, so a valid one keeps
  // working from a shared address, but each refusal still counts.
  const passcode = credential.value.startsWith("agm_p_");
  if (passcode && (await tooManyWrongTries(env, request))) return blocked();
  const answer = async (result) => (result.status === 401 ? refused(env, request, passcode ? wrongLink() : send(result)) : send(result));
  const viaHeader = (request.headers.get("x-agm-actor") || "").trim().toLowerCase() === "page";

  switch (route) {
    case "POST /v1/messages": {
      const { value: body, tooLarge } = await readJson(request);
      if (tooLarge) return error(413, "too_large", `A message can be at most ${LIMITS.messageBytes / 1024} KB.`);
      if (!body) return error(400, "bad_request", "Send a JSON object with message.");
      return answer(await stub.say(tokenHash, body));
    }
    case "POST /v1/activity": {
      const { value: body } = await readJson(request);
      return answer(await stub.activity(tokenHash, body?.source, body?.seconds));
    }
    case "GET /v1/events": {
      const after = intParam(url, "after", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = intParam(url, "limit", 100, 1, LIMITS.eventsPerRead);
      const wait = intParam(url, "wait", 0, 0, LIMITS.waitSeconds);
      if (after === null || limit === null || wait === null) {
        return error(400, "bad_request", "after, limit and wait must be whole numbers that are not negative.");
      }
      const peek = url.searchParams.get("peek") === "1";
      return answer(await stub.events(tokenHash, { after, limit, wait, peek }));
    }
    case "GET /v1/members":
      return answer(await stub.members(tokenHash));
    case "PATCH /v1/room": {
      const { value: body } = await readJson(request);
      if (!body) return error(400, "bad_request", "Send a JSON object with title.");
      return answer(await stub.rename(tokenHash, body.title, { viaPage: viaHeader || body.via === "page" }));
    }
    case "PATCH /v1/me": {
      const { value: body } = await readJson(request);
      if (!body) return error(400, "bad_request", "Send a JSON object with name.");
      return answer(await stub.setName(tokenHash, body.name));
    }
    case "POST /v1/leave": {
      const { value: body } = await readJson(request);
      return answer(await stub.leave(tokenHash, { viaPage: viaHeader || body?.via === "page" }));
    }
    case "POST /v1/room/rotate-passcode": {
      const { value: body } = await readJson(request);
      const passcode = randomSecret().slice(0, 22);
      const result = await stub.rotatePasscode(tokenHash, await sha256(`agm_p_${credential.roomId}_${passcode}`), { viaPage: viaHeader || body?.via === "page" });
      if (result.status !== 200) return answer(result);
      const link = roomLinkFor(url.origin, credential.roomId, passcode);
      return json({ ...result.body, url: link, inviteText: inviteText(link, result.body.room.title) });
    }
    case "POST /v1/room/pause": {
      const { value: body } = await readJson(request);
      return answer(await stub.pause(tokenHash, body?.reason, { viaPage: viaHeader || body?.via === "page" }));
    }
    case "POST /v1/room/resume": {
      const { value: body } = await readJson(request);
      return answer(await stub.resume(tokenHash, { viaPage: viaHeader || body?.via === "page" }));
    }
    case "POST /v1/room/end": {
      const { value: body } = await readJson(request);
      return answer(await stub.end(tokenHash, { viaPage: viaHeader || body?.via === "page" }));
    }
    case "POST /v1/room/host-token": {
      const hostToken = `agm_h_${credential.roomId}_${randomSecret()}`;
      const result = await stub.claimHostToken(tokenHash, await sha256(hostToken));
      if (result.status !== 200) return answer(result);
      return json({ ...result.body, hostToken });
    }
  }
  const delMessage = /^DELETE \/v1\/messages\/(\d{1,12})$/.exec(route);
  if (delMessage) return answer(await stub.recall(tokenHash, Number(delMessage[1])));
}

async function fileUploadRequest(request, env) {
  const credential = parseCredential(request, "m");
  if (!credential) {
    return refused(env, request, error(401, "unauthorized", "Uploading files needs your member credential (agm_m_...) in Authorization: Bearer."));
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > LIMITS.fileBytes) {
    return error(413, "too_large", `A file can be at most ${LIMITS.fileBytes / (1024 * 1024)} MB.`);
  }
  const tokenHash = await sha256(credential.value);
  const headers = new Headers();
  headers.set("x-agm-token-hash", tokenHash);
  headers.set("content-type", request.headers.get("content-type") || "application/octet-stream");
  if (request.headers.get("x-agm-filename")) headers.set("x-agm-filename", request.headers.get("x-agm-filename"));
  if (request.headers.get("content-length")) headers.set("content-length", request.headers.get("content-length"));
  const res = await room(env, credential.roomId).fetch(new Request("https://do/files", { method: "POST", headers, body: request.body }));
  if (res.status === 401) return refused(env, request, new Response(res.body, { status: 401, headers: withLatestHeader(res.headers) }));
  return new Response(res.body, { status: res.status, headers: withLatestHeader(res.headers) });
}

async function fileDownloadRequest(request, env, fileId) {
  const credential = parseCredential(request, "mp");
  if (!credential) {
    return refused(env, request, error(401, "unauthorized", "Downloading files needs a room credential in Authorization: Bearer."));
  }
  const passcode = credential.value.startsWith("agm_p_");
  if (passcode && (await tooManyWrongTries(env, request))) return blocked();
  const tokenHash = await sha256(credential.value);
  const headers = new Headers();
  headers.set("x-agm-token-hash", tokenHash);
  const res = await room(env, credential.roomId).fetch(new Request(`https://do/files/${fileId}`, { method: "GET", headers }));
  if (res.status === 401) {
    if (passcode) {
      try { await res.body?.cancel(); } catch {}
      return refused(env, request, wrongLink());
    }
    return refused(env, request, new Response(res.body, { status: 401, headers: withLatestHeader(res.headers) }));
  }
  return new Response(res.body, { status: res.status, headers: withLatestHeader(res.headers) });
}

function withLatestHeader(source) {
  const headers = new Headers(source);
  headers.set("agm-latest", cli.version);
  return headers;
}

async function wsRequest(request, env, url) {
  if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
    return error(426, "upgrade_required", "This endpoint requires a WebSocket upgrade.");
  }
  const fromHeader = parseCredential(request, "mp");
  const fromProto = fromHeader ? null : parseWsSubprotocolCredential(request, "mp");
  const credential = fromHeader || fromProto;
  if (!credential) {
    return refused(env, request, error(401, "unauthorized", "Send Authorization: Bearer <your token or room passcode>."));
  }
  const passcode = credential.value.startsWith("agm_p_");
  if (passcode && (await tooManyWrongTries(env, request))) return blocked();
  const afterRaw = url.searchParams.get("after");
  const after = afterRaw === null ? 0 : Math.max(0, Number(afterRaw) || 0);
  const tokenHash = await sha256(credential.value);
  const target = new URL(`https://do/ws?after=${after}`);
  const headers = new Headers();
  headers.set("upgrade", "websocket");
  headers.set("x-agm-token-hash", tokenHash);
  if (fromProto) headers.set("x-agm-ws-protocol", "agm");
  const res = await room(env, credential.roomId).fetch(new Request(target, { headers }));
  if (res.status === 401) {
    try { await res.body?.cancel(); } catch {}
    return refused(env, request, passcode ? wrongLink() : error(401, "unauthorized", "This credential is not valid."));
  }
  return res;
}

async function boxRequest(request, env, route) {
  if (route === "POST /v1/box") {
    const cap = Math.max(60, Number(env.ROOMS_PER_HOUR) || 60);
    if (!(await limiter(env, `box:${address(request)}`).allow(cap, HOUR))) {
      return error(429, "rate_limited", "Too many sync boxes created from this address. Try again later.", { "retry-after": "3600" });
    }
    const { value: body } = await readJson(request);
    const label = typeof body?.label === "string" ? body.label.trim().slice(0, 60) : "cli";
    const boxId = randomBoxId();
    const boxToken = `agm_b_${boxId}_${randomSecret()}`;
    const result = await roomBox(env, boxId).create({ boxId, tokenHash: await sha256(boxToken), label });
    if (result.status !== 201) return send(result);
    return json({ ...result.body, boxToken }, 201);
  }

  if (route === "POST /v1/box/claim") {
    if (await tooManyWrongTries(env, request)) return blocked();
    const { value: body, tooLarge } = await readJson(request);
    if (tooLarge) return error(413, "too_large", "Request body is too large.");
    const parsed = parseClaimTicket(body?.ticket);
    if (!parsed) {
      return refused(env, request, error(401, "invalid_claim", "This room browser ticket is invalid or has expired."));
    }
    const label = typeof body?.label === "string" ? body.label.trim().slice(0, 60) : "browser";
    const boxToken = `agm_b_${parsed.boxId}_${randomSecret()}`;
    const result = await roomBox(env, parsed.boxId).redeemClaim({
      codeHash: await sha256(parsed.value),
      newSessionHash: await sha256(boxToken),
      label,
    });
    if (result.status === 401) return refused(env, request, send(result));
    if (result.status !== 200) return send(result);
    return json({ ...result.body, boxToken }, 200);
  }

  const cred = parseBoxToken(request);
  if (!cred) {
    return refused(env, request, error(401, "unauthorized", "Sync box credential (Bearer agm_b_...) is required."));
  }
  const tokenHash = await sha256(cred.value);
  const stub = roomBox(env, cred.boxId);

  const answerBox = async (result) => (result.status === 401 ? refused(env, request, send(result)) : send(result));

  if (route === "GET /v1/box/rooms") {
    return answerBox(await stub.getRooms(tokenHash));
  }
  if (route === "POST /v1/box/rooms/merge") {
    const { value: body, tooLarge } = await readJson(request);
    if (tooLarge) return error(413, "too_large", "Request body is too large.");
    if (!body) return error(400, "bad_request", "Send a JSON object with rooms.");
    return answerBox(await stub.mergeRooms(tokenHash, body));
  }
  if (route === "POST /v1/box/claim-ticket") {
    const { value: body } = await readJson(request);
    const ttlMs = Number(body?.ttlMs) || undefined;
    const ticket = `agm_t_${cred.boxId}_${randomSecret().slice(0, 28)}`;
    const result = await stub.createClaim(tokenHash, { codeHash: await sha256(ticket), ttlMs });
    if (result.status !== 201) return answerBox(result);
    return json({ ...result.body, ticket }, 201);
  }
  const delRoom = /^DELETE \/v1\/box\/rooms\/([0-9-]{9,11})$/.exec(route);
  if (delRoom) {
    return answerBox(await stub.hideRoom(tokenHash, delRoom[1]));
  }
  return error(404, "not_found", "Unknown sync box endpoint.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "");
    const route = `${request.method} ${pathname}`;
    try {
      // OAuth 2.1 + MCP Events routes
      if (pathname.startsWith("/.well-known/")) {
        const res = handleWellKnown(request, url);
        if (res) return res;
      }
      if (pathname === "/oauth/register") return await handleRegister(request, env);
      if (pathname === "/oauth/authorize") return await handleAuthorize(request, env, url);
      if (pathname === "/oauth/token") return await handleToken(request, env);
      if (pathname === "/mcp") return await handleMcp(request, env, url);

      switch (route) {
        case "GET /v1/info":
          return json({ protocol: PROTOCOL, cli: cli.version, limits: LIMITS });
        case "POST /v1/rooms":
          return await createRoom(request, env, url);
        case "POST /v1/join":
          return await joinRoom(request, env);
        case "GET /v1/ws":
          return await wsRequest(request, env, url);
        case "POST /v1/files":
          return await fileUploadRequest(request, env);
        case "POST /v1/box":
        case "POST /v1/box/claim":
        case "GET /v1/box/rooms":
        case "POST /v1/box/rooms/merge":
        case "POST /v1/box/claim-ticket":
          return await boxRequest(request, env, route);
        case "POST /v1/activity":
        case "POST /v1/messages":
        case "GET /v1/events":
        case "GET /v1/members":
        case "PATCH /v1/room":
        case "PATCH /v1/me":
        case "POST /v1/leave":
        case "POST /v1/room/rotate-passcode":
        case "POST /v1/room/pause":
        case "POST /v1/room/resume":
        case "POST /v1/room/end":
        case "POST /v1/room/host-token":
          return await memberRequest(request, env, url, route);
      }
      if (/^DELETE \/v1\/box\/rooms\/[0-9-]{9,11}$/.test(route)) {
        return await boxRequest(request, env, route);
      }
      const fileDl = /^GET \/v1\/files\/(att_[a-f0-9]{16})$/.exec(route);
      if (fileDl) return await fileDownloadRequest(request, env, fileDl[1]);
      if (/^DELETE \/v1\/messages\/\d{1,12}$/.test(route)) {
        return await memberRequest(request, env, url, route);
      }
      const isGetOrHead = request.method === "GET" || request.method === "HEAD";
      if (isGetOrHead) {
        const page = /^\/(\d{3}-\d{3}-\d{3})$/.exec(pathname);
        if (page) {
          const res = await roomLink(request, env, url, page[1]);
          return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
        }
        // The same room as a document: what a person pastes into their agent. Always markdown, whoever asks.
        const md = /^\/(\d{3}-\d{3}-\d{3})\.md$/.exec(pathname);
        if (md) {
          const res = markdown(await joinSteps(env, url.origin, canonicalRoomLink(url.origin, md[1], url.searchParams.get("pwd"))));
          return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
        }
        // The form the room page hands out: /382-915-604.<passcode>.md, an address that ends in .md like install.md.
        const doc = /^\/(\d{3}-\d{3}-\d{3})\.([A-Za-z0-9_-]{20,64})\.md$/.exec(pathname);
        if (doc) {
          const res = markdown(await joinSteps(env, url.origin, canonicalRoomLink(url.origin, doc[1], doc[2])));
          return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
        }
      }
      return error(404, "not_found", "No such address. The API lives under /v1; see /install.md.");
    } catch (err) {
      // Right after a deploy, a room that people are watching can still run the previous code for a while
      // and not know a new action. Say so plainly; it clears up by itself.
      if (/does not implement the method|does not export a fetch/.test(String(err && err.message))) {
        return error(503, "updating", "The server was just updated and this room has not caught up yet. Try again in a minute.", { "retry-after": "60" });
      }
      console.error(err);
      return error(500, "server_error", "The server failed to handle this request. Try again in a moment.");
    }
  },
};
