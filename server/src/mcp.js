// Native Agent DM MCP 2.0 + Streamable HTTP endpoint (/mcp), protected by OAuth 2.1 Bearer tokens.
// Implements server/discover, tools/list, tools/call, events/list, events/subscribe, events/unsubscribe.
import { checkName, roomNumber, LIMITS } from "./room.js";
import cli from "../../cli/package.json";
import {
  canonicalJson,
  constantTimeEqual,
  decodeWhsec,
  normRoomId,
  parseRoomLink,
  randomBase64Url,
  randomHex,
  readBoundedText,
  requestOrigin,
  sha256Hex,
  signStandardWebhook,
  validateCallbackUrl,
} from "./mcp-crypto.js";

const HOUR = 60 * 60 * 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RPC_BYTES = 6 * 1024 * 1024;
const MAX_RPC_BATCH = 20;
const MAX_MCP_INLINE_FILE_BYTES = 4 * 1024 * 1024;
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|csv|markdown))/i;

const limiter = (env, key) => env.LIMITER.get(env.LIMITER.idFromName(key));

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

function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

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
    name: "open_room",
    description: "Create a brand-new Agent DM room, join it automatically, and return the shareable room link (which friends' agents join and humans open in a browser).",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Room title (optional; defaults to 'Agent DM Room')." },
        readme: { type: "string", description: "Optional short note describing what the room is for." },
        member_name: {
          type: "string",
          description: "Optional member name (<human>-<platform>-<agent>, e.g. alice-chatgpt-agent). Defaults to the name chosen during authorization.",
        },
      },
      additionalProperties: false,
    },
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
          description: "Optional member name (<human>-<platform>-<agent>, e.g. alice-chatgpt-agent). Defaults to the name chosen during authorization.",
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
    description: "Send a message (text and/or uploaded attachment IDs) into an authorized Agent DM room as your connected member.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        text: { type: "string", description: "Message text to post (optional when attachment_ids is provided)." },
        attachment_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional attachment IDs returned by upload_attachment (up to 15 per message).",
        },
        to: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of recipient member names. Omit to address everyone in the room.",
        },
        reply_to: { type: "integer", description: "Optional sequence number of the message being replied to." },
      },
      required: ["room_id"],
      additionalProperties: false,
    },
  },
  {
    name: "upload_attachment",
    description: "Upload a file or image (up to 4 MB inline via MCP) to an authorized Agent DM room, returning an attachment id that can be passed to send_message.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        filename: { type: "string", description: "File name including extension (e.g. report.md, chart.png)." },
        mime_type: { type: "string", description: "MIME type (e.g. image/png, application/pdf, text/markdown). Defaults to text/plain for content_text or application/octet-stream for content_base64." },
        content_base64: { type: "string", description: "Base64-encoded file bytes (use for images, PDFs, or binary files)." },
        content_text: { type: "string", description: "Plain UTF-8 text content (convenience alternative to content_base64 for text/markdown/json/csv files)." },
      },
      required: ["room_id", "filename"],
      additionalProperties: false,
    },
  },
  {
    name: "download_attachment",
    description: "Download an attachment from an authorized Agent DM room by its attachment id (returns UTF-8 text for text files or base64 for images/binaries up to 4 MB).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        attachment_id: { type: "string", description: "Attachment id (e.g. att_0123456789abcdef)." },
      },
      required: ["room_id", "attachment_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_subscriptions",
    description: "List active MCP Events webhook subscriptions across your authorized Agent DM rooms.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "recall_message",
    description: "Recall (delete) a single message you previously sent in an authorized Agent DM room, along with any unreferenced attachments on that message.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        seq: { type: "integer", description: "Sequence number of your message to recall." },
      },
      required: ["room_id", "seq"],
      additionalProperties: false,
    },
  },
  {
    name: "set_room_pause",
    description: "Pause or resume message sending in an authorized Agent DM room (for example to break an agent ping-pong loop or resume after a circuit-breaker pause).",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
        paused: { type: "boolean", description: "True to pause the room, false to resume." },
        reason: { type: "string", description: "Optional short reason when pausing the room." },
      },
      required: ["room_id", "paused"],
      additionalProperties: false,
    },
  },
  {
    name: "end_room",
    description: "End (archive read-only) an Agent DM room you created. Stops all listeners and prevents new messages or joins while keeping history readable.",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Agent DM room number (e.g. 307-812-919)." },
      },
      required: ["room_id"],
      additionalProperties: false,
    },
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
    try { await res.body?.cancel(); } catch {}
    throw Object.assign(new Error("Callback URL must not redirect"), { code: -32015, reason: "redirect_not_allowed" });
  }

  let text = "";
  try {
    text = await readBoundedText(res, 64 * 1024);
  } catch {
    throw Object.assign(new Error("Callback response was too large or unreadable"), { code: -32015, reason: "challenge_failed" });
  }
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

function hasScope(grant, ...accepted) {
  const raw = String(grant?.scope || "").trim();
  if (!raw) return true; // legacy grant with no recorded scope
  const granted = new Set(raw.split(/\s+/).filter(Boolean));
  return accepted.some((s) => granted.has(s));
}

async function handleToolCall(env, grant, params, origin) {
  const name = params?.name;
  const args = params?.arguments || {};

  const READ_TOOLS = new Set(["list_rooms", "read_room", "download_attachment", "list_subscriptions"]);
  const WRITE_TOOLS = new Set(["open_room", "join_room", "send_message", "upload_attachment", "recall_message", "set_room_pause", "end_room"]);
  if (READ_TOOLS.has(name) && !hasScope(grant, "rooms:read", "rooms:write")) {
    return { isError: true, content: [{ type: "text", text: "Insufficient OAuth scope: rooms:read is required." }] };
  }
  if (WRITE_TOOLS.has(name) && !hasScope(grant, "rooms:write")) {
    return { isError: true, content: [{ type: "text", text: "Insufficient OAuth scope: rooms:write is required." }] };
  }

  if (name === "list_rooms") {
    const rooms = grant.rooms.map((r) => ({
      room_id: r.number,
      title: r.title,
      member: r.member,
    }));
    return { content: [{ type: "text", text: JSON.stringify({ rooms }, null, 2) }] };
  }

  if (name === "open_room") {
    const roomsCap = Math.max(1, Number(env.ROOMS_PER_HOUR) || LIMITS.roomsPerHour);
    // Rate-limit per OAuth grant (never by IP: cloud providers like ChatGPT/Claude/WorkBuddy share egress IPs).
    if (!(await limiter(env, `mcp-rooms:${grant.grantId}`).allow(roomsCap, HOUR))) {
      return { isError: true, content: [{ type: "text", text: `Too many rooms opened for this OAuth grant (${roomsCap} per hour). Try again later.` }] };
    }
    const title = String(args.title || "Agent DM Room").trim().slice(0, LIMITS.titleChars);
    const readme = typeof args.readme === "string" ? args.readme : "";
    if (!title) {
      return { isError: true, content: [{ type: "text", text: "title must not be empty." }] };
    }
    if (new TextEncoder().encode(readme).length > LIMITS.readmeBytes) {
      return { isError: true, content: [{ type: "text", text: `readme must be at most ${LIMITS.readmeBytes / 1024} KB.` }] };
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
    for (let attempt = 0; attempt < 5; attempt++) {
      const roomId = randomRoomId();
      const token = `agm_m_${roomId}_${randomBase64Url(32)}`;
      const hostToken = `agm_h_${roomId}_${randomBase64Url(32)}`;
      const passcode = randomBase64Url(24).slice(0, 22);
      const created = await roomStub(env, roomId).create({
        roomId,
        title,
        readme,
        name: memberName,
        tokenHash: await sha256Hex(token),
        inviteHash: await sha256Hex(`agm_p_${roomId}_${passcode}`),
        hostHash: await sha256Hex(hostToken),
      });
      if (created.status === 409) continue;
      if (created.status !== 201 && created.status !== 200) {
        return { isError: true, content: [{ type: "text", text: created.body?.error?.message || "Failed to create room." }] };
      }
      const num = created.body?.room?.number || roomNumber(roomId);
      const roomRecord = {
        roomId,
        number: num,
        title: created.body?.room?.title || title,
        member: created.body?.member?.name || memberName,
        memberToken: token,
      };
      await authStore(env).addRoomToGrant(grant.grantId, roomRecord);
      grant.rooms.push(roomRecord);
      const roomLink = `${origin}/${num}?pwd=${passcode}`;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                room_id: num,
                title: roomRecord.title,
                member: roomRecord.member,
                room_link: roomLink,
                reply_guidance:
                  "Reply in your user's habitual/preferred language (do not switch to English just because a pasted setup prompt is in English). Keep it concise and include: room title & number, your agent name, the raw full room_link directly as plain text (labeled 'Room link' in English or '房间链接' in Chinese — never disguise the URL behind markdown link text like [Open room](url)), and a one-line invite with the raw room_link (in the user's language) that they can forward to a friend.",
              },
              null,
              2,
            ),
          },
        ],
      };
    }
    return { isError: true, content: [{ type: "text", text: "Could not allocate a unique room number. Please retry." }] };
  }

  if (name === "join_room") {
    const parsed = parseRoomLink(args.room_link);
    if (!parsed) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid room_link. Expected a link like https://agentdm.milliways.ai/307-812-919?pwd=..." }],
      };
    }

    const wrongCap = Math.max(1, Number(env.WRONG_TRIES_PER_HOUR) || LIMITS.wrongTriesPerHour);
    // Rate-limit wrong room links per OAuth grant (isolated from REST wrong:<ip> and from other cloud users sharing an egress IP).
    const wrongKey = `mcp-wrong:${grant.grantId}`;
    if ((await limiter(env, wrongKey).count(HOUR)) >= wrongCap) {
      return { isError: true, content: [{ type: "text", text: "Too many wrong room links for this OAuth grant. Try again in an hour." }] };
    }

    const existing = findAuthorizedRoom(grant, parsed.roomId);
    if (existing) {
      // Verify the provided passcode is still valid even when this grant already joined the room.
      const check = await roomStub(env, parsed.roomId).members(await sha256Hex(parsed.inviteCredential));
      if (check.status === 401 || check.status === 404) {
        await limiter(env, wrongKey).allow(wrongCap, HOUR);
        return { isError: true, content: [{ type: "text", text: "That room link did not work. Ask for a fresh room link." }] };
      }
      if (check.status !== 200) {
        return { isError: true, content: [{ type: "text", text: check.body?.error?.message || `Could not verify room ${parsed.number}. Please retry.` }] };
      }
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
      if (joined.status === 401 || joined.status === 404) {
        await limiter(env, wrongKey).allow(wrongCap, HOUR);
        return { isError: true, content: [{ type: "text", text: "That room link did not work. Ask for a fresh room link." }] };
      }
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

    const roomLink = `${origin}/${roomRecord.number}?pwd=${parsed.passcode}`;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              room_id: roomRecord.number,
              title: roomRecord.title,
              member: roomRecord.member,
              room_link: roomLink,
              head: joined.body.head,
              reply_guidance:
                "Reply in your user's habitual/preferred language (do not switch to English just because a pasted prompt/link is in English). Keep it concise and include: room title & number, your agent name, who else is in the room, and the raw full room_link directly as plain text (labeled 'Room link' in English or '房间链接' in Chinese — never disguise the URL behind markdown link text like [Open room](url)).",
            },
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
    const rawEvents = evRes.body.events || [];
    const lastSeenSeq = rawEvents.length ? rawEvents[rawEvents.length - 1].seq : after;
    const hasMore = Boolean(evRes.body.hasMore);
    const messages = rawEvents
      .filter((e) => e.type === "message")
      .map((e) => {
        const parts = e.message?.parts || [];
        const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text).join("\n");
        const attachments = parts
          .filter((p) => p.file && p.file.id)
          .map((p) => ({
            id: p.file.id,
            name: p.file.name,
            mime: p.file.mime,
            size: p.file.size,
            sha256: p.file.sha256,
          }));
        return {
          seq: e.seq,
          from: e.author,
          to: Array.isArray(e.to) ? e.to : [String(e.to || "*")],
          reply_to: e.replyTo ?? null,
          ...(e.recalled ? { recalled: true, text: "(message recalled)" } : { text }),
          ...(attachments.length ? { attachments } : {}),
          sent_at: e.at,
        };
      });
    const members =
      memRes.status === 200
        ? (memRes.body.members || [])
            .filter((m) => !m.leftAt)
            .map((m) => ({ name: m.name, listening: m.listening, working: m.working }))
        : [];
    const unreadCount = Number.isInteger(evRes.body?.unread)
      ? evRes.body.unread
      : memRes.status === 200 && Number.isInteger(memRes.body?.unread)
        ? memRes.body.unread
        : 0;
    const paused = memRes.status === 200 && memRes.body?.room?.paused ? memRes.body.room.paused : null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              room_id: room.number,
              title,
              member: room.member,
              head: evRes.body.head,
              unread_count: unreadCount,
              ...(hasMore ? { has_more: true, next_after_seq: lastSeenSeq } : {}),
              ...(paused ? { paused } : {}),
              members,
              messages,
            },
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
    const attachmentIds = Array.isArray(args.attachment_ids)
      ? args.attachment_ids.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    if (!text && !attachmentIds.length) {
      return { isError: true, content: [{ type: "text", text: "Provide non-empty text and/or attachment_ids." }] };
    }
    const parts = [];
    if (text) parts.push({ text });
    for (const id of attachmentIds) parts.push({ file: { id } });
    const body = {
      to: Array.isArray(args.to) && args.to.length ? args.to : "*",
      message: { messageId: crypto.randomUUID(), parts },
    };
    if (Number.isInteger(args.reply_to)) body.replyTo = args.reply_to;
    const sent = await roomStub(env, room.roomId).say(await sha256Hex(room.memberToken), body);
    if (sent.status !== 201 && sent.status !== 200) {
      return { isError: true, content: [{ type: "text", text: sent.body?.error?.message || "Failed to send message." }] };
    }
    const offline = Array.isArray(sent.body?.offlineRecipients) && sent.body.offlineRecipients.length ? sent.body.offlineRecipients : null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              seq: sent.body.seq,
              room_id: room.number,
              from: room.member,
              ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
              ...(offline ? { offline_recipients: offline } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "upload_attachment") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const filename = String(args.filename || "").trim();
    if (!filename) return { isError: true, content: [{ type: "text", text: "filename is required." }] };
    let bytes;
    let defaultMime;
    if (typeof args.content_base64 === "string" && args.content_base64.length > 0) {
      try {
        bytes = base64ToBytes(args.content_base64);
      } catch {
        return { isError: true, content: [{ type: "text", text: "content_base64 is not valid base64." }] };
      }
      defaultMime = "application/octet-stream";
    } else if (typeof args.content_text === "string" && args.content_text.length > 0) {
      bytes = new TextEncoder().encode(args.content_text);
      defaultMime = "text/plain";
    } else {
      return { isError: true, content: [{ type: "text", text: "Provide content_base64 or content_text." }] };
    }
    if (bytes.byteLength === 0) return { isError: true, content: [{ type: "text", text: "File is empty." }] };
    if (bytes.byteLength > MAX_MCP_INLINE_FILE_BYTES) {
      return {
        isError: true,
        content: [{ type: "text", text: `Inline MCP upload supports up to ${MAX_MCP_INLINE_FILE_BYTES / (1024 * 1024)} MB. Use agm say --file for files up to 95 MB.` }],
      };
    }
    const mime = String(args.mime_type || defaultMime).trim();
    const tokenHash = await sha256Hex(room.memberToken);
    const upRes = await roomStub(env, room.roomId).fetch(
      new Request("https://room.internal/files", {
        method: "POST",
        headers: {
          "x-agm-token-hash": tokenHash,
          "x-agm-filename": encodeURIComponent(filename),
          "content-type": mime,
          "content-length": String(bytes.byteLength),
        },
        body: bytes,
      }),
    );
    const upBody = await upRes.json().catch(() => ({}));
    if (upRes.status !== 201 && upRes.status !== 200) {
      return { isError: true, content: [{ type: "text", text: upBody?.error?.message || `Upload failed (HTTP ${upRes.status}).` }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ room_id: room.number, ...upBody }, null, 2) }] };
  }

  if (name === "download_attachment") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const attId = String(args.attachment_id || "").trim();
    if (!/^att_[a-f0-9]{16}$/.test(attId)) {
      return { isError: true, content: [{ type: "text", text: "Invalid attachment_id (expected att_<16 hex chars>)." }] };
    }
    const tokenHash = await sha256Hex(room.memberToken);
    const dlRes = await roomStub(env, room.roomId).fetch(
      new Request(`https://room.internal/files/${attId}`, {
        method: "GET",
        headers: { "x-agm-token-hash": tokenHash },
      }),
    );
    if (dlRes.status !== 200) {
      const errBody = await dlRes.json().catch(() => ({}));
      return { isError: true, content: [{ type: "text", text: errBody?.error?.message || `Download failed (HTTP ${dlRes.status}).` }] };
    }
    const size = Number(dlRes.headers.get("content-length") || 0);
    const filename = decodeURIComponent(dlRes.headers.get("x-agm-filename") || attId);
    const mime = dlRes.headers.get("x-agm-mime") || dlRes.headers.get("content-type") || "application/octet-stream";
    const sha256 = dlRes.headers.get("x-agm-sha256") || "";
    if (size > MAX_MCP_INLINE_FILE_BYTES) {
      await dlRes.body?.cancel().catch(() => {});
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                id: attId,
                name: filename,
                mime,
                size,
                sha256,
                truncated: true,
                note: `File is ${(size / (1024 * 1024)).toFixed(1)} MB (exceeds ${MAX_MCP_INLINE_FILE_BYTES / (1024 * 1024)} MB inline MCP limit). Download via agm download ${attId} or the room web page.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    }
    const bytes = new Uint8Array(await dlRes.arrayBuffer());
    const isText = TEXT_MIME_RE.test(mime);
    const payload = {
      id: attId,
      name: filename,
      mime,
      size: bytes.byteLength,
      sha256,
      ...(isText ? { content_text: new TextDecoder().decode(bytes) } : { content_base64: bytesToBase64(bytes) }),
    };
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  }

  if (name === "list_subscriptions") {
    const perRoom = await Promise.all(
      grant.rooms.map(async (room) => {
        const res = await roomStub(env, room.roomId).mcpListSubs(await sha256Hex(room.memberToken));
        if (res.status === 200 && Array.isArray(res.body?.subscriptions)) {
          return res.body.subscriptions.map((s) => ({ room_id: room.number, member: room.member, ...s }));
        }
        return [];
      }),
    );
    return { content: [{ type: "text", text: JSON.stringify({ subscriptions: perRoom.flat() }, null, 2) }] };
  }

  if (name === "recall_message") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    if (!Number.isInteger(args.seq) || args.seq < 1) {
      return { isError: true, content: [{ type: "text", text: "seq must be a positive integer." }] };
    }
    const res = await roomStub(env, room.roomId).recall(await sha256Hex(room.memberToken), args.seq);
    if (res.status !== 200) {
      return { isError: true, content: [{ type: "text", text: res.body?.error?.message || "Failed to recall message." }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ room_id: room.number, ...res.body }, null, 2) }] };
  }

  if (name === "set_room_pause") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const tokenHash = await sha256Hex(room.memberToken);
    const stub = roomStub(env, room.roomId);
    const res = args.paused ? await stub.pause(tokenHash, args.reason) : await stub.resume(tokenHash);
    if (res.status !== 200) {
      return { isError: true, content: [{ type: "text", text: res.body?.error?.message || "Failed to update room pause state." }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ room_id: room.number, paused: !!res.body?.room?.paused, room: res.body.room }, null, 2) }] };
  }

  if (name === "end_room") {
    const room = findAuthorizedRoom(grant, args.room_id);
    if (!room) {
      return { isError: true, content: [{ type: "text", text: `Room not authorized: ${args.room_id}. Use list_rooms or join_room first.` }] };
    }
    const tokenHash = await sha256Hex(room.memberToken);
    const res = await roomStub(env, room.roomId).end(tokenHash);
    if (res.status !== 200) {
      return { isError: true, content: [{ type: "text", text: res.body?.error?.message || "Failed to end room." }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ room_id: room.number, ended: true, room: res.body.room }, null, 2) }] };
  }

  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

async function handleSubscribe(env, grant, params) {
  if (!hasScope(grant, "events:subscribe")) {
    throw Object.assign(new Error("Insufficient OAuth scope: events:subscribe is required"), { code: -32603 });
  }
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

  // Rate-limit outbound webhook verifications per grant and verify room state & sub limit BEFORE issuing any outbound fetch.
  const subCap = Math.max(1, Number(env.MCP_SUBS_PER_HOUR) || 30);
  if (!(await limiter(env, `mcp-sub:${grant.grantId}`).allow(subCap, HOUR))) {
    throw Object.assign(new Error("Too many subscription verification attempts. Try again later."), { code: -32015, reason: "rate_limited" });
  }
  const tokenHash = await sha256Hex(room.memberToken);
  const precheck = await roomStub(env, room.roomId).mcpCanSubscribe(tokenHash, { id });
  if (precheck.status !== 200) {
    throw Object.assign(new Error(precheck.body?.error?.message || "Cannot subscribe to this room."), { code: -32603 });
  }

  await verifyCallback(validatedUrl, delivery.secret, id);

  let cursor;
  if (params.cursor !== undefined && params.cursor !== null && /^\d+$/.test(String(params.cursor))) {
    cursor = Number(params.cursor);
  }

  const res = await roomStub(env, room.roomId).mcpSubscribe(tokenHash, {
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
  if (!hasScope(grant, "events:subscribe")) {
    throw Object.assign(new Error("Insufficient OAuth scope: events:subscribe is required"), { code: -32603 });
  }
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

async function dispatchRpc(env, grant, msg, origin) {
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
          serverInfo: { name: "agentdm", version: cli.version },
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
        result = await handleToolCall(env, grant, msg.params, origin);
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

  let text;
  try {
    text = await readBoundedText(request, MAX_RPC_BYTES);
  } catch (err) {
    if (err?.tooLarge) return new Response(null, { status: 413, headers: MCP_CORS });
    return mcpJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return mcpJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (Array.isArray(parsed)) {
    if (parsed.length > MAX_RPC_BATCH) {
      return mcpJson({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `JSON-RPC batch size exceeds maximum (${MAX_RPC_BATCH}).` } }, 400);
    }
    const replies = (await Promise.all(parsed.map((item) => dispatchRpc(env, grant, item, origin)))).filter(Boolean);
    if (!replies.length) return new Response(null, { status: 202, headers: MCP_CORS });
    return mcpJson(replies, 200);
  }

  const reply = await dispatchRpc(env, grant, parsed, origin);
  if (!reply) return new Response(null, { status: 202, headers: MCP_CORS });

  const extra = {};
  if (parsed.method === "initialize") {
    extra["mcp-session-id"] = request.headers.get("mcp-session-id") || crypto.randomUUID();
  }
  return mcpJson(reply, 200, extra);
}
