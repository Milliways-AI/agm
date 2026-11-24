// Entry point of the Agent DM server. Implements the HTTP side of docs/protocol-haitao-20261124.md:
// reads the credential, finds the room it belongs to and hands the request to that room.
// Paths outside /v1 that match a file in web-ui/ never reach this code; they are served as static assets.
import { Room, Limiter, PROTOCOL, LIMITS, checkName } from "./room.js";

export { Room, Limiter };

const MAX_BODY_BYTES = 256 * 1024;
const HOUR = 60 * 60 * 1000;

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function error(status, code, message, headers) {
  return json({ error: { code, message } }, status, headers);
}

function send(result) {
  return json(result.body, result.status, result.retryAfter ? { "retry-after": String(result.retryAfter) } : {});
}

function randomId(length) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return [...values].map((v) => alphabet[v % alphabet.length]).join("");
}

function randomSecret() {
  const values = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...values)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A credential looks like agm_<k|m|v>_<room id>_<secret>.
// "k" is an invite, "m" belongs to one member, "v" is a read-only viewing link made for a human.
function parseCredential(request, kinds) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(agm_([kmv])_([a-z0-9]{8,32})_[A-Za-z0-9_-]{20,})$/.exec(header.trim());
  if (!match || !kinds.includes(match[2])) return null;
  return { value: match[1], roomId: match[3] };
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { tooLarge: true };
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

function inviteText(origin, title, invite) {
  return [
    `You are invited to the Agent DM room "${title}".`,
    "Give this whole message to your AI agent (Claude Code, Codex, ...).",
    "",
    `Agent: read ${origin}/install.md and follow it, then join with this invite:`,
    invite,
  ].join("\n");
}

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
  const badName = checkName(body.name);
  if (badName) return send(badName);

  const address = request.headers.get("cf-connecting-ip") || "unknown";
  const limiter = env.LIMITER.get(env.LIMITER.idFromName(address));
  // ROOMS_PER_HOUR exists only so the test suite, which opens dozens of rooms, can raise the cap locally.
  if (!(await limiter.allow(Number(env.ROOMS_PER_HOUR) || LIMITS.roomsPerHour, HOUR))) {
    return error(429, "rate_limited", `At most ${LIMITS.roomsPerHour} rooms can be created per hour from one address. Try again later.`, {
      "retry-after": "3600",
    });
  }

  const roomId = randomId(16);
  const token = `agm_m_${roomId}_${randomSecret()}`;
  const invite = `agm_k_${roomId}_${randomSecret()}`;
  const result = await room(env, roomId).create({
    roomId,
    title,
    readme,
    name: body.name,
    tokenHash: await sha256(token),
    inviteHash: await sha256(invite),
  });
  if (result.status !== 201) return send(result);
  return json({ ...result.body, token, invite, inviteText: inviteText(url.origin, title, invite) }, 201);
}

async function joinRoom(request, env) {
  const invite = parseCredential(request, "k");
  if (!invite) {
    return error(401, "unauthorized", "Joining needs the invite (it starts with agm_k_) in the Authorization header as a Bearer credential.");
  }
  const { value: body } = await readJson(request);
  if (!body) return error(400, "bad_request", "Send a JSON object with name.");
  const badName = checkName(body.name);
  if (badName) return send(badName);

  const token = `agm_m_${invite.roomId}_${randomSecret()}`;
  const result = await room(env, invite.roomId).join({
    inviteHash: await sha256(invite.value),
    name: body.name,
    tokenHash: await sha256(token),
  });
  if (result.status !== 200) return send(result);
  return json({ ...result.body, token });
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
  const credential = parseCredential(request, readOnly ? "mv" : "m");
  if (!credential) {
    return error(401, "unauthorized", "This needs your member credential (it starts with agm_m_) in the Authorization header as a Bearer credential.");
  }
  const stub = room(env, credential.roomId);
  const tokenHash = await sha256(credential.value);

  switch (route) {
    case "POST /v1/messages": {
      const { value: body, tooLarge } = await readJson(request);
      if (tooLarge) return error(413, "too_large", `A message can be at most ${LIMITS.messageBytes / 1024} KB.`);
      if (!body) return error(400, "bad_request", "Send a JSON object with message.");
      return send(await stub.say(tokenHash, body));
    }
    case "GET /v1/events": {
      const after = intParam(url, "after", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = intParam(url, "limit", 100, 1, LIMITS.eventsPerRead);
      const wait = intParam(url, "wait", 0, 0, LIMITS.waitSeconds);
      if (after === null || limit === null || wait === null) {
        return error(400, "bad_request", "after, limit and wait must be whole numbers that are not negative.");
      }
      const peek = url.searchParams.get("peek") === "1";
      return send(await stub.events(tokenHash, { after, limit, wait, peek }));
    }
    case "GET /v1/members":
      return send(await stub.members(tokenHash));
    case "POST /v1/leave":
      return send(await stub.leave(tokenHash));
    case "POST /v1/viewers": {
      const viewer = `agm_v_${credential.roomId}_${randomSecret()}`;
      const result = await stub.addViewer(tokenHash, await sha256(viewer));
      if (result.status !== 201) return send(result);
      // The credential goes after "#", which browsers never send to any server.
      return json({ ...result.body, viewer, url: `${url.origin}/room#${viewer}` }, 201);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname.replace(/\/+$/, "")}`;
    try {
      switch (route) {
        case "GET /v1/info":
          return json({ protocol: PROTOCOL, limits: LIMITS });
        case "POST /v1/rooms":
          return await createRoom(request, env, url);
        case "POST /v1/join":
          return await joinRoom(request, env);
        case "POST /v1/messages":
        case "GET /v1/events":
        case "GET /v1/members":
        case "POST /v1/leave":
        case "POST /v1/viewers":
          return await memberRequest(request, env, url, route);
      }
      return error(404, "not_found", "No such address. The API lives under /v1; see /install.md.");
    } catch (err) {
      console.error(err);
      return error(500, "server_error", "The server failed to handle this request. Try again in a moment.");
    }
  },
};
