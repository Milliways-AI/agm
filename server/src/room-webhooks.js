// Native MCP Events webhook subscriptions and signed Standard Webhooks delivery for Room DOs.
import { signStandardWebhook, validateCallbackUrl } from "./mcp-crypto.js";

const MAX_MCP_EVENT_BYTES = 256 * 1024;
const enc = new TextEncoder();
const ok = (body, status = 200) => ({ status, body });
const fail = (status, code, message, extra) => ({ status, body: { error: { code, message } }, ...extra });
const iso = (ms) => (ms ? new Date(ms).toISOString() : undefined);
const bytes = (s) => enc.encode(s).length;

export function isAddressedToMember(to, targetMember, memberCount) {
  if (Array.isArray(to)) return to.includes(targetMember);
  if (to === "*" || to === undefined) return memberCount <= 2;
  return to === targetMember;
}

export function buildMcpPayload(roomInfo, seq, author, atMs, to, parts) {
  const text = (parts || [])
    .map((p) => {
      if (typeof p.text === "string") return p.text;
      if (p.file && typeof p.file.id === "string") return `[file: ${p.file.name || p.file.id} (${p.file.size || 0} B, id: ${p.file.id})]`;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .slice(0, 12000);
  const toList = Array.isArray(to) ? to : to ? [String(to)] : ["*"];
  const sentAt = iso(atMs);
  return {
    eventId: `evt_${roomInfo.id}_${seq}`,
    name: "message.mentioned",
    timestamp: sentAt,
    data: {
      room_id: roomInfo.number || roomInfo.id,
      room_title: roomInfo.title,
      seq,
      from: author,
      to: toList,
      text,
      sent_at: sentAt,
    },
    cursor: String(seq),
  };
}

export function scheduleMcpDelivery(room, seq, author, atMs, fields) {
  const subs = room.sql
    .exec("SELECT * FROM mcp_subs WHERE member != ? AND (refresh_before IS NULL OR refresh_before > ?)", author, atMs)
    .toArray();
  if (!subs.length) return;
  const memberCount = room.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
  const roomInfo = room.roomInfo();
  for (const sub of subs) {
    if (!isAddressedToMember(fields.to, sub.member, memberCount)) {
      room.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", seq, sub.id);
      continue;
    }
    const payload = buildMcpPayload(roomInfo, seq, author, atMs, fields.to, fields.parts);
    room.ctx.waitUntil(deliverMcpWebhook(room, sub, seq, payload));
  }
}

export async function deliverMcpWebhook(room, sub, seq, payload) {
  const allowLocal = room.env?.MCP_ALLOW_LOCAL_WEBHOOK === "1";
  let targetUrl;
  try {
    targetUrl = validateCallbackUrl(sub.url, { allowLocal });
  } catch {
    return false;
  }
  const body = JSON.stringify(payload);
  if (bytes(body) > MAX_MCP_EVENT_BYTES) return false;

  const backoffs = [0, 1500];
  for (let i = 0; i < backoffs.length; i++) {
    if (backoffs[i]) await new Promise((r) => setTimeout(r, backoffs[i]));
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      let sig = await signStandardWebhook(sub.secret, payload.eventId, ts, body);
      if (sub.prev_secret && sub.prev_secret_until && Date.now() < sub.prev_secret_until) {
        sig += ` ${await signStandardWebhook(sub.prev_secret, payload.eventId, ts, body)}`;
      }
      const res = await fetch(targetUrl, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          "webhook-id": payload.eventId,
          "webhook-timestamp": ts,
          "webhook-signature": sig,
          "x-mcp-subscription-id": sub.id,
        },
        body,
      });
      const status = res.status;
      const okRes = res.ok;
      try { await res.body?.cancel(); } catch {}
      if (status >= 300 && status < 400) {
        return false;
      }
      if (okRes) {
        room.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", seq, sub.id);
        return true;
      }
      if (status === 410) {
        room.sql.exec("DELETE FROM mcp_subs WHERE id = ?", sub.id);
        return false;
      }
      if (status === 413 || (status >= 400 && status < 500 && status !== 429)) {
        return false;
      }
    } catch {
      // Retry once on transient error
    }
  }
  return false;
}

export function mcpCanSubscribe(room, tokenHash, { id }) {
  const me = room.auth(tokenHash);
  if (!me) return room.unauthorized();
  if (room.isEnded()) return room.roomEndedError();
  const now = Date.now();
  room.sql.exec("DELETE FROM mcp_subs WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now);
  const existing = room.one("SELECT member FROM mcp_subs WHERE id = ?", id);
  if (existing && existing.member !== me.name) {
    return fail(403, "forbidden", "Subscription belongs to another member.");
  }
  if (!existing) {
    const subCount = room.one("SELECT COUNT(*) AS n FROM mcp_subs WHERE member = ?", me.name).n;
    if (subCount >= 10) {
      return fail(429, "limit_reached", "At most 10 active MCP subscriptions per member in a room.");
    }
  }
  return ok({ allowed: true });
}

export function mcpSubscribe(room, tokenHash, { id, name, argsJson, url, secret, refreshBeforeMs, cursor }) {
  const me = room.auth(tokenHash);
  if (!me) return room.unauthorized();
  if (room.isEnded()) return room.roomEndedError();
  const now = Date.now();
  room.sql.exec("DELETE FROM mcp_subs WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now);

  const existing = room.one("SELECT * FROM mcp_subs WHERE id = ?", id);
  if (existing && existing.member !== me.name) {
    return fail(403, "forbidden", "Subscription belongs to another member.");
  }
  if (!existing) {
    const subCount = room.one("SELECT COUNT(*) AS n FROM mcp_subs WHERE member = ?", me.name).n;
    if (subCount >= 10) {
      return fail(429, "limit_reached", "At most 10 active MCP subscriptions per member in a room.");
    }
  }
  const prevSecret = existing && existing.secret !== secret ? existing.secret : existing?.prev_secret || null;
  const prevSecretUntil = existing && existing.secret !== secret ? now + 60_000 : existing?.prev_secret_until || null;

  const head = room.head();
  let startSeq = existing ? existing.last_seq : head;
  const hasCursor = Number.isInteger(cursor) && cursor >= 0;
  if (hasCursor) startSeq = Math.min(cursor, head);

  room.sql.exec(
    `INSERT OR REPLACE INTO mcp_subs
     (id, member, name, args_json, url, secret, prev_secret, prev_secret_until, refresh_before, last_seq, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    me.name,
    name,
    argsJson,
    url,
    secret,
    prevSecret,
    prevSecretUntil,
    refreshBeforeMs ?? null,
    startSeq,
    existing ? existing.created_at : now,
  );

  let truncated = false;
  if (hasCursor && startSeq < head) {
    const missed = room.sql
      .exec("SELECT * FROM events WHERE seq > ? AND type = 'message' AND author != ? ORDER BY seq LIMIT 21", startSeq, me.name)
      .toArray();
    if (missed.length > 20) truncated = true;
    const toSend = missed.slice(0, 20);
    if (toSend.length) {
      const sub = room.one("SELECT * FROM mcp_subs WHERE id = ?", id);
      const memberCount = room.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
      const roomInfo = room.roomInfo();
      room.ctx.waitUntil(
        (async () => {
          for (const ev of toSend) {
            const to = JSON.parse(ev.recipients);
            if (!isAddressedToMember(to, me.name, memberCount)) {
              room.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", ev.seq, id);
              continue;
            }
            const payload = buildMcpPayload(roomInfo, ev.seq, ev.author, ev.at, to, JSON.parse(ev.parts));
            await deliverMcpWebhook(room, sub, ev.seq, payload);
          }
        })(),
      );
    }
  }

  room.broadcastPresence();
  return ok({
    id,
    refreshBefore: refreshBeforeMs ? iso(refreshBeforeMs) : null,
    cursor: String(startSeq),
    truncated,
  });
}

export function mcpUnsubscribe(room, tokenHash, { id, name, url }) {
  const me = room.auth(tokenHash);
  if (!me) return room.unauthorized();
  if (id) {
    room.sql.exec("DELETE FROM mcp_subs WHERE id = ? AND member = ?", id, me.name);
  } else if (name && url) {
    room.sql.exec("DELETE FROM mcp_subs WHERE member = ? AND name = ? AND url = ?", me.name, name, url);
  }
  room.broadcastPresence();
  return ok({});
}

export function mcpListSubs(room, tokenHash) {
  const me = room.auth(tokenHash);
  if (!me) return room.unauthorized();
  const now = Date.now();
  room.sql.exec("DELETE FROM mcp_subs WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now);
  const rows = room.sql
    .exec("SELECT id, name, args_json, refresh_before, last_seq, created_at FROM mcp_subs WHERE member = ? ORDER BY created_at", me.name)
    .toArray()
    .map((r) => ({
      id: r.id,
      name: r.name,
      arguments: JSON.parse(r.args_json),
      refreshBefore: r.refresh_before ? iso(r.refresh_before) : null,
      lastSeq: r.last_seq,
      createdAt: iso(r.created_at),
    }));
  return ok({ subscriptions: rows });
}
