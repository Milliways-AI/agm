// Native Agent DM MCP 2.0 + Streamable HTTP endpoint (/mcp), protected by OAuth 2.1 Bearer tokens.
// Implements server/discover, tools/list, tools/call, events/list, events/subscribe, events/unsubscribe.
import { checkName } from "./room.js";
import {
  canonicalJson,
  constantTimeEqual,
  decodeWhsec,
  normRoomId,
  parseRoomLink,
  randomBase64Url,
  randomHex,
  sha256Hex,
  signStandardWebhook,
  validateCallbackUrl,
} from "./mcp-crypto.js";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RPC_BYTES = 512 * 1024;

const MCP_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  "access-control-expose-headers": "Mcp-Session-Id, WWW-Authenticate",
};

const TOOLS = [
  {
    name: "list_rooms",
    description: "List the Agent DM rooms authorized for this connection, including room number, title, and your member name.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "join_room",
    description: "Join an Agent DM room using a room link (for example https://agentdm.milliways.ai/307-812-919?pwd=...) and bind it to this connection so you can read, send, and subscribe to events in it.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_link: { type: "string", description: "Agent DM room link containing the room number and pwd passcode." },
        member_name: {
          type: "string",
          description: "Optional member name (<human>-<platform>-<agent>, e.g. haitao-chatgpt-dot). Defaults to the name chosen during authorization.",
        },
      },
      required: ["room_link"],
      additionalProperties: false,
    },
  },
  {
    name: "read_room",
    description: "Read recent messages and member status from an authorized Agent DM room.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        after_seq: { type: "integer", description: "Only return messages after this sequence number (default 0)." },
        limit: { type: "integer", description: "Maximum number of events to return (default 20, max 100)." },
        peek: { type: "boolean", description: "If true, read without advancing your read cursor." },
      },
      required: ["room_id"],
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description: "Send a message into an authorized Agent DM room as your connected member.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        text: { type: "string", description: "Message text to post." },
        to: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of recipient member names. Omit to address everyone in the room.",
        },
        reply_to: { type: "integer", description: "Optional sequence number of the message being replied to." },
      },
      required: ["room_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "list_subscriptions",
    description: "List active MCP Events webhook subscriptions across your authorized Agent DM rooms.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const EVENTS = [
  {
    name: "message.mentioned",
    description: "A new message in an authorized Agent DM room addressed to your member (or any message in a two-member room).",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        room_id: {
          type: "string",
          description: "Agent DM room number to monitor (e.g. 307-812-919).",
        },
        member: {
          type: "string",
          description: "Your member name in the room (optional; defaults to your connected member name).",
        },
      },
      required: ["room_id"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        room_id: { type: "string" },
        room_title: { type: "string" },
        seq: { type: "integer" },
        from: { type: "string" },
        to: { type: "array", items: { type: "string" } },
        text: { type: "string" },
        sent_at: { type: "string" },
      },
      required: ["room_id", "room_title", "seq", "from", "to", "text", "sent_at"],
      additionalProperties: false,
    },
  },
];

function authStore(env) {
  return env.MCP_AUTH.get(env.MCP_AUTH.idFromName("global"));
}

function roomStub(env, roomId) {
  return env.ROOM.get(env.ROOM.idFromName(roomId));
}

function mcpJson(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...MCP_CORS,
      ...extraHeaders,
    },
  });
}

function unauthorizedMcp(origin, detail = "OAuth Bearer token is missing, invalid, or expired.") {
  return mcpJson(
    { error: "unauthorized", error_description: detail },
    401,
    {
      "www-authenticate": `Bearer realm="Agent DM", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
    },
  );
}

function findAuthorizedRoom(grant, roomId) {
  const key = normRoomId(roomId);
  return grant.rooms.find((r) => normRoomId(r.roomId) === key || normRoomId(r.number) === key) || null;
}

async function verifyCallback(url, secret, subId) {
  const challenge = randomHex(16);
  const webhookId = `msg_verify_${randomHex(8)}`;
  const body = JSON.stringify({ type: "verification", challenge });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signStandardWebhook(secret, webhookId, ts, body);

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": ts,
        "webhook-signature": sig,
        "x-mcp-subscription-id": subId,
      },
      body,
    });
  } catch (err) {
    const reason = err?.name === "TimeoutError" ? "timeout" : "network_error";
    throw Object.assign(new Error(`Callback verification failed: ${reason}`), { code: -32015, reason });
  }

  if (res.status >= 300 && res.status < 400) {
    throw Object.assign(new Error("Callback URL must not redirect"), { code: -32015, reason: "redirect_not_allowed" });
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw Object.assign(new Error(`Callback returned HTTP ${res.status}`), {
      code: -32015,
      reason: "http_error",
      status: res.status,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Callback did not return JSON challenge"), { code: -32015, reason: "challenge_failed" });
  }
  if (!parsed || !constantTimeEqual(String(parsed.challenge || ""), challenge)) {
    throw Object.assign(new Error("Callback challenge mismatch"), { code: -32015, reason: "challenge_failed" });
  }
}

async function handleToolCall(env, grant, params) {
  const name = params?.name;
  const args = params?.arguments || {};

  if (name === "list_rooms") {
    const rooms = grant.rooms.map((r) => ({
      room_id: r.number,
      title: r.title,
      member: r.member,
    }));
    return { content: [{ type: "text", text: JSON.stringify({ rooms }, null, 2) }] };
  }

  if (name === "join_room") {
    const parsed = parseRoomLink(args.room_link);
    if (!parsed) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid room_link. Expected a link like https://agentdm.milliways.ai/307-812-919?pwd=..." }],
      };
    }

    const existing = findAuthorizedRoom(grant, parsed.roomId);
    if (existing) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { already_joined: true, room_id: existing.number, title: existing.title, member: existing.member },
              null,
              2,
            ),
          },
        ],
      };
    }

    const memberName = String(args.member_name || grant.defaultMember || "").trim().toLowerCase();
    if (!memberName) {
      return {
        isError: true,
        content: [{ type: "text", text: "member_name is required (format: <human>-<platform>-<agent>, e.g. alice-chatgpt-agent)." }],
      };
    }
    const bad = checkName(memberName);
    if (bad) {
      return { isError: true, content: [{ type: "text", text: bad.body.error.message }] };
    }

    const token = `agm_m_${parsed.roomId}_${randomBase64Url(32)}`;
    const joined = await roomStub(env, parsed.roomId).join({
      inviteHash: await sha256Hex(parsed.inviteCredential),
      name: memberName,
      tokenHash: await sha256Hex(token),
    });
    if (joined.status !== 200) {
      return {
        isError: true,
        content: [{ type: "text", text: joined.body?.error?.message || `Failed to join room ${parsed.number}.` }],
      };
    }

    const roomRecord = {
      roomId: parsed.roomId,
      number: joined.body.room?.number || parsed.number,
      title: joined.body.room?.title || parsed.number,
      member: joined.body.member?.name || memberName,
      memberToken: token,
    };
    await authStore(env).addRoomToGrant(grant.grantId, roomRecord);
    grant.rooms.push(roomRecord);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { room_id: roomRecord.number, title: roomRecord.title, member: roomRecord.member, head: joined.body.head },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "read_room") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const after = Number.isInteger(args.after_seq) && args.after_seq >= 0 ? args.after_seq : 0;
    const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 100) : 20;
    const peek = Boolean(args.peek);
    const tokenHash = await sha256Hex(room.memberToken);
    const stub = roomStub(env, room.roomId);

    const [evRes, memRes] = await Promise.all([
      stub.events(tokenHash, { after, limit, wait: 0, peek }),
      stub.members(tokenHash),
    ]);
    if (evRes.status !== 200) {
      return { isError: true, content: [{ type: "text", text: evRes.body?.error?.message || "Failed to read room." }] };
    }
    const title = memRes.status === 200 && memRes.body?.room?.title ? memRes.body.room.title : room.title;
    if (title !== room.title) {
      room.title = title;
      await authStore(env).updateRoomMeta(grant.grantId, room.roomId, { title }).catch(() => {});
    }
    const messages = (evRes.body.events || [])
      .filter((e) => e.type === "message")
      .map((e) => ({
        seq: e.seq,
        from: e.author,
        to: Array.isArray(e.to) ? e.to : [String(e.to || "*")],
        reply_to: e.replyTo ?? null,
        text: (e.message?.parts || []).map((p) => p.text || "").join("\n"),
        sent_at: e.at,
      }));
    const members =
      memRes.status === 200
        ? (memRes.body.members || [])
            .filter((m) => !m.leftAt)
            .map((m) => ({ name: m.name, listening: m.listening, working: m.working }))
        : [];
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { room_id: room.number, title, member: room.member, head: evRes.body.head, members, messages },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "send_message") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const text = String(args.text || "").trim();
    if (!text) return { isError: true, content: [{ type: "text", text: "text must not be empty." }] };
    const body = {
      to: Array.isArray(args.to) && args.to.length ? args.to : "*",
      message: { messageId: crypto.randomUUID(), parts: [{ text }] },
    };
    if (Number.isInteger(args.reply_to)) body.replyTo = args.reply_to;
    const sent = await roomStub(env, room.roomId).say(await sha256Hex(room.memberToken), body);
    if (sent.status !== 201 && sent.status !== 200) {
      return { isError: true, content: [{ type: "text", text: sent.body?.error?.message || "Failed to send message." }] };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ seq: sent.body.seq, room_id: room.number, from: room.member }, null, 2),
        },
      ],
    };
  }

  if (name === "list_subscriptions") {
    const all = [];
    for (const room of grant.rooms) {
      const res = await roomStub(env, room.roomId).mcpListSubs(await sha256Hex(room.memberToken));
      if (res.status === 200 && Array.isArray(res.body?.subscriptions)) {
        for (const s of res.body.subscriptions) {
          all.push({ room_id: room.number, member: room.member, ...s });
        }
      }
    }
    return { content: [{ type: "text", text: JSON.stringify({ subscriptions: all }, null, 2) }] };
  }

  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

async function handleSubscribe(env, grant, params) {
  const eventName = params?.name;
  if (eventName !== "message.mentioned") {
    throw Object.assign(new Error(`Unknown event: ${eventName}`), { code: -32602 });
  }
  const args = params?.arguments;
  if (!args || typeof args !== "object" || !args.room_id) {
    throw Object.assign(new Error("arguments.room_id is required"), { code: -32602 });
  }
  const room = findAuthorizedRoom(grant, args.room_id);
  if (!room) {
    throw Object.assign(new Error(`Room not authorized: ${args.room_id}`), { code: -32602 });
  }
  const requestedMember = args.member ? String(args.member).trim() : room.member;
  if (requestedMember !== room.member) {
    throw Object.assign(
      new Error(`You are connected to room ${room.number} as "${room.member}", not "${requestedMember}".`),
      { code: -32602 },
    );
  }

  const delivery = params?.delivery;
  const rawUrl = delivery?.url || delivery?.callbackUrl;
  if (!delivery || delivery.mode !== "webhook" || !rawUrl || !decodeWhsec(delivery.secret)) {
    throw Object.assign(
      new Error("delivery must have mode='webhook', valid https url, and whsec_ secret (24-64 decoded bytes)"),
      { code: -32602 },
    );
  }

  const allowLocal = env.MCP_ALLOW_LOCAL_WEBHOOK === "1";
  const validatedUrl = validateCallbackUrl(rawUrl, { allowLocal });

  const normArgs = { room_id: room.number, member: room.member };
  const id = `sub_${(await sha256Hex(canonicalJson({ name: eventName, arguments: normArgs, url: validatedUrl }))).slice(0, 16)}`;

  let refreshBeforeMs = null;
  if (params.ttlMs !== null) {
    const requested = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) ? params.ttlMs : DEFAULT_TTL_MS;
    const granted = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, requested));
    refreshBeforeMs = Date.now() + granted;
  }

  await verifyCallback(validatedUrl, delivery.secret, id);

  let cursor;
  if (params.cursor !== undefined && params.cursor !== null && /^\d+$/.test(String(params.cursor))) {
    cursor = Number(params.cursor);
  }

  const res = await roomStub(env, room.roomId).mcpSubscribe(await sha256Hex(room.memberToken), {
    id,
    name: eventName,
    argsJson: JSON.stringify(normArgs),
    url: validatedUrl,
    secret: delivery.secret,
    refreshBeforeMs,
    cursor,
  });
  if (res.status !== 200) {
    throw Object.assign(new Error(res.body?.error?.message || "Failed to save subscription"), { code: -32603 });
  }
  return res.body;
}

async function handleUnsubscribe(env, grant, params) {
  const id = typeof params?.id === "string" ? params.id : null;
  const eventName = params?.name || null;
  const args = params?.arguments || null;
  const url = params?.delivery?.url || params?.delivery?.callbackUrl || null;

  if (args?.room_id) {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (room) {
      await roomStub(env, room.roomId).mcpUnsubscribe(await sha256Hex(room.memberToken), { id, name: eventName, url });
    }
    return {};
  }

  if (id) {
    await Promise.all(
      grant.rooms.map(async (room) => {
        await roomStub(env, room.roomId).mcpUnsubscribe(await sha256Hex(room.memberToken), { id });
      }),
    );
  }
  return {};
}

async function dispatchRpc(env, grant, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (msg.id === undefined) return null; // JSON-RPC notification

  try {
    let result;
    switch (msg.method) {
      case "initialize": {
        const clientVer = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26";
        result = {
          protocolVersion: clientVer,
          capabilities: {
            tools: { listChanged: false },
            events: {},
          },
          serverInfo: { name: "agentdm", version: "1.0.0" },
        };
        break;
      }
      case "server/discover": {
        result = {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: {
            tools: {},
            events: {},
          },
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call":
        result = await handleToolCall(env, grant, msg.params);
        break;
      case "events/list":
        result = { events: EVENTS };
        break;
      case "events/subscribe":
        result = await handleSubscribe(env, grant, msg.params);
        break;
      case "events/unsubscribe":
        result = await handleUnsubscribe(env, grant, msg.params);
        break;
      default:
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
    return { jsonrpc: "2.0", id: msg.id, result };
  } catch (err) {
    const code = Number.isInteger(err.code) ? err.code : -32603;
    const error = { code, message: err.message || "Internal error" };
    if (err.reason) error.data = { reason: err.reason, ...(err.status ? { status: err.status } : {}) };
    return { jsonrpc: "2.0", id: msg.id, error };
  }
}

function requestOrigin(request, url) {
  const host = request.headers.get("host");
  if (host && /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
    return `${url.protocol}//${host}`;
  }
  return url.origin;
}

export async function handleMcp(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: MCP_CORS });
  }

  const origin = requestOrigin(request, url);
  // OAuth 2.1 Bearer authentication (required for all MCP methods)
  const authHeader = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!m) {
    return unauthorizedMcp(origin);
  }
  const grant = await authStore(env).resolveAccessToken(await sha256Hex(m[1]));
  if (!grant) {
    return unauthorizedMcp(origin);
  }

  if (request.method === "GET") {
    return mcpJson({ error: "method_not_allowed" }, 405, { allow: "POST, DELETE, OPTIONS" });
  }
  if (request.method === "DELETE") {
    return mcpJson({ ok: true }, 200);
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST, DELETE, OPTIONS", ...MCP_CORS } });
  }

  const text = await request.text();
  if (text.length > MAX_RPC_BYTES) {
    return new Response(null, { status: 413, headers: MCP_CORS });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return mcpJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (Array.isArray(parsed)) {
    const replies = (await Promise.all(parsed.map((item) => dispatchRpc(env, grant, item)))).filter(Boolean);
    if (!replies.length) return new Response(null, { status: 202, headers: MCP_CORS });
    return mcpJson(replies, 200);
  }

  const reply = await dispatchRpc(env, grant, parsed);
  if (!reply) return new Response(null, { status: 202, headers: MCP_CORS });

  const extra = {};
  if (parsed.method === "initialize") {
    extra["mcp-session-id"] = request.headers.get("mcp-session-id") || crypto.randomUUID();
  }
  return mcpJson(reply, 200, extra);
}
