// One Durable Object per room. Implements docs/protocol-haitao-20261124.md: the event log, the members and waiting.
import { DurableObject } from "cloudflare:workers";
import { decodeWhsec, generateWhsec, randomHex, signStandardWebhook, validateCallbackUrl } from "./mcp-crypto.js";
import cli from "../../cli/package.json";

const MAX_MCP_EVENT_BYTES = 256 * 1024;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const WEBHOOK_EVENTS = new Set(["message", "join", "leave", "rename", "name", "recall", "pause", "resume", "*"]);
const WEBHOOK_MAX_PER_MEMBER = 5;
const WEBHOOK_MAX_CONSECUTIVE_FAILURES = 10;
const WEBHOOK_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];
const FILE_CHUNK_BYTES = 512 * 1024;
const FILE_ID_RE = /^att_[a-f0-9]{16}$/;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
const SAFE_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

export const PROTOCOL = "0.9";
export const LIMITS = {
  messageBytes: 64 * 1024,
  fileBytes: 95 * 1024 * 1024,
  filesPerMessage: 15,
  filesPerRoom: 10000,
  roomFileBytes: 9 * 1024 * 1024 * 1024,
  uploadsPerHour: 300,
  titleChars: 200,
  readmeBytes: 16 * 1024,
  members: 100,
  waitSeconds: 50,
  eventsPerRead: 200,
  messagesPerMinute: 30,
  messagesPerHour: 300,
  loopMessagesPerMinute: 20,
  roomsPerHour: 20,
  renamesPerHour: 20,
  wrongTriesPerHour: 30,
  idleDays: 90,
};

function sanitizeFileName(raw) {
  let name = String(raw || "").trim();
  try { name = decodeURIComponent(name); } catch {}
  name = name.replace(/\\/g, "/").split("/").pop() || "";
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069"<>|:*?]/g, "").trim();
  if (!name || name === "." || name === "..") return "file";
  return name.slice(0, 180);
}

function sanitizeMime(raw) {
  const base = String(raw || "").split(";")[0].trim().toLowerCase();
  return MIME_RE.test(base) ? base : "application/octet-stream";
}

function contentDisposition(inline, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function sha256HexBytes(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A room number is nine digits written 382-915-604, like a meeting number. (For a few hours on 2026-11-24
// rooms got ten letters written abc-defg-hij instead; those keep working.)
export const hasRoomNumber = (id) => /^(\d{9}|[a-z]{10})$/.test(id);
export const roomNumber = (id) => (/^\d/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : `${id.slice(0, 3)}-${id.slice(3, 7)}-${id.slice(7)}`);

// <human>-<computer>-<agent>: three or more parts joined by '-', so a room shows whose agent each member is and where it runs.
const NAME_RE = /^[a-z0-9][a-z0-9._]*(-[a-z0-9._]+){2,}$/;
// Who an event is signed by when a human did it from the room page. It has a space, so it can never be a member name.
export const PAGE_AUTHOR = "room page";
const DAY = 24 * 60 * 60 * 1000;
const enc = new TextEncoder();

const ok = (body, status = 200) => ({ status, body });
const fail = (status, code, message, extra) => ({ status, body: { error: { code, message } }, ...extra });
const iso = (ms) => (ms ? new Date(ms).toISOString() : undefined);
const bytes = (s) => enc.encode(s).length;

export function checkName(name) {
  if (typeof name !== "string" || name.length > 40 || !NAME_RE.test(name)) {
    return fail(
      400,
      "bad_name",
      "name must be <human>-<computer>-<agent>, for example amy-macbook-claude: three parts joined by '-', lowercase letters and digits, at most 40 characters. With agm, leave --as out and the name is made for you.",
    );
  }
  return null;
}

const LISTENING_GRACE_MS = 12_000;

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.waiters = new Set();
    this.lastListen = new Map();
    this.alarmSetAt = 0;
    // Tables are created only when a room is created, so a request carrying a made-up room id stores nothing.
    this.exists = this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='room'").toArray().length > 0;
    if (this.exists) this.migrate();
  }

  // Tables added after the first release; rooms created earlier get them on their next request.
  migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS activity (token_hash TEXT, source TEXT, until_ms INTEGER, PRIMARY KEY (token_hash, source))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS viewers (token_hash TEXT PRIMARY KEY, created_by TEXT, created_at INTEGER)");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_subs (
        id TEXT PRIMARY KEY,
        member TEXT NOT NULL,
        name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        prev_secret TEXT,
        prev_secret_until INTEGER,
        refresh_before INTEGER,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec("CREATE INDEX IF NOT EXISTS mcp_subs_member ON mcp_subs (member)");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        member TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        events_json TEXT NOT NULL,
        all_messages INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_delivered_at INTEGER,
        last_status INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        disabled_at INTEGER,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec("CREATE INDEX IF NOT EXISTS webhooks_member ON webhooks (member)");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS webhook_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec("CREATE INDEX IF NOT EXISTS webhook_outbox_next ON webhook_outbox (next_attempt_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS webhook_outbox_wh ON webhook_outbox (webhook_id)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_type_at ON events (type, at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_type_seq ON events (type, seq)");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        chunks INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec("CREATE INDEX IF NOT EXISTS attachments_author_at ON attachments (author, created_at)");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS attachment_chunks (
        attachment_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (attachment_id, idx)
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_guard (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused_at INTEGER,
        paused_by TEXT,
        paused_reason TEXT
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS recalls (
        seq INTEGER PRIMARY KEY,
        author TEXT NOT NULL,
        recalled_at INTEGER NOT NULL
      )
    `);
  }

  // ---- storage helpers ----

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  roomInfo() {
    const r = this.one("SELECT id, title, readme, created_at, invite_hash FROM room");
    const info = { id: r.id, title: r.title, readme: r.readme, createdAt: iso(r.created_at) };
    // Rooms opened since protocol 0.6 have a room number: their id, written 382-915-604.
    if (hasRoomNumber(r.id)) info.number = roomNumber(r.id);
    const guard = this.one("SELECT paused_at, paused_by, paused_reason FROM room_guard WHERE id = 1");
    if (guard?.paused_at) {
      info.paused = {
        at: iso(guard.paused_at),
        by: guard.paused_by,
        ...(guard.paused_reason ? { reason: guard.paused_reason } : {}),
      };
    }
    return info;
  }

  head() {
    return this.one("SELECT COALESCE(MAX(seq), 0) AS head FROM events").head;
  }

  append(type, author, fields = {}) {
    const now = Date.now();
    const recipientsJson = fields.to === undefined ? null : JSON.stringify(fields.to);
    const partsJson = fields.parts === undefined ? null : JSON.stringify(fields.parts);
    const row = this.one(
      "INSERT INTO events (type, author, at, recipients, parts, reply_to, client_id) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      type,
      author,
      now,
      recipientsJson,
      partsJson,
      fields.replyTo ?? null,
      fields.messageId ?? null,
    );
    // Wake everyone waiting, except the author: your own events never end your own wait.
    for (const w of [...this.waiters]) if (w.viewer || w.name !== author) w.wake();
    const ev = this.toEvent({
      seq: row.seq,
      type,
      author,
      at: now,
      recipients: recipientsJson,
      parts: partsJson,
      reply_to: fields.replyTo ?? null,
      client_id: fields.messageId ?? null,
    });
    // Push live to connected WebSocket listeners (survives Durable Object hibernation).
    const sockets = this.ctx.getWebSockets?.() || [];
    if (sockets.length) {
      const payload = JSON.stringify({ type: "events", events: [ev], head: row.seq, cli: cli.version });
      for (const ws of sockets) {
        try {
          const att = ws.deserializeAttachment?.();
          if (!att || (!att.viewer && att.name === author)) continue;
          ws.send(payload);
        } catch {
          // closed socket; cleaned up by runtime
        }
      }
      this.broadcastPresence();
    }
    if (type === "message") {
      this.scheduleMcpDelivery(row.seq, author, now, fields);
    }
    this.scheduleWebhookDelivery(ev, author, fields);
    return row.seq;
  }

  isAddressedToMember(to, targetMember, memberCount) {
    if (Array.isArray(to)) return to.includes(targetMember);
    if (to === "*" || to === undefined) return memberCount <= 2;
    return to === targetMember;
  }

  buildMcpPayload(roomInfo, seq, author, atMs, to, parts) {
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

  scheduleMcpDelivery(seq, author, atMs, fields) {
    const subs = this.sql
      .exec("SELECT * FROM mcp_subs WHERE member != ? AND (refresh_before IS NULL OR refresh_before > ?)", author, atMs)
      .toArray();
    if (!subs.length) return;
    const memberCount = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
    const roomInfo = this.roomInfo();
    for (const sub of subs) {
      if (!this.isAddressedToMember(fields.to, sub.member, memberCount)) {
        this.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", seq, sub.id);
        continue;
      }
      const payload = this.buildMcpPayload(roomInfo, seq, author, atMs, fields.to, fields.parts);
      this.ctx.waitUntil(this.deliverMcpWebhook(sub, seq, payload));
    }
  }

  async deliverMcpWebhook(sub, seq, payload) {
    const allowLocal = this.env?.MCP_ALLOW_LOCAL_WEBHOOK === "1";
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
          this.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", seq, sub.id);
          return true;
        }
        if (status === 410) {
          this.sql.exec("DELETE FROM mcp_subs WHERE id = ?", sub.id);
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

  // ---- server-side Room Webhooks (Standard Webhooks HMAC-SHA256 + DO alarm retry) ----

  allowLocalWebhook() {
    return this.env?.AGM_ALLOW_LOCAL_WEBHOOK === "1" || this.env?.MCP_ALLOW_LOCAL_WEBHOOK === "1";
  }

  webhookRetryDelays() {
    const base = Number(this.env?.AGM_WEBHOOK_RETRY_MS);
    if (Number.isFinite(base) && base >= 50 && base <= 60_000) {
      return [base, base * 2, base * 4, base * 8];
    }
    return WEBHOOK_RETRY_DELAYS_MS;
  }

  formatWebhook(row) {
    return {
      id: row.id,
      url: row.url,
      events: JSON.parse(row.events_json),
      all: !!row.all_messages,
      createdAt: iso(row.created_at),
      lastDeliveredSeq: row.last_seq,
      ...(row.last_delivered_at ? { lastDeliveredAt: iso(row.last_delivered_at) } : {}),
      ...(row.last_status !== null && row.last_status !== undefined ? { lastStatus: row.last_status } : {}),
      consecutiveFailures: row.consecutive_failures || 0,
      ...(row.disabled_at ? { disabledAt: iso(row.disabled_at) } : {}),
    };
  }

  buildWebhookPayload(roomInfo, member, ev, fields) {
    const payload = {
      type: "event",
      eventId: `evt_${roomInfo.id}_${ev.seq}`,
      room: { id: roomInfo.id, ...(roomInfo.number ? { number: roomInfo.number } : {}), title: roomInfo.title },
      member,
      event: ev,
    };
    if (ev.type === "message" && Array.isArray(fields?.parts)) {
      payload.text = fields.parts
        .map((p) => (p.text !== undefined ? p.text : p.file ? `[file: ${p.file.name || p.file.id}${p.file.size ? `, ${p.file.size} bytes` : ""}]` : ""))
        .filter(Boolean)
        .join("\n")
        .slice(0, 12000);
    }
    return payload;
  }

  scheduleWebhookDelivery(ev, author, fields) {
    const hooks = this.sql
      .exec("SELECT * FROM webhooks WHERE disabled_at IS NULL AND member != ?", author)
      .toArray();
    if (!hooks.length) return;
    const memberCount = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
    const roomInfo = this.roomInfo();
    for (const hook of hooks) {
      let subscribed;
      try {
        subscribed = JSON.parse(hook.events_json);
      } catch {
        continue;
      }
      if (!subscribed.includes("*") && !subscribed.includes(ev.type)) continue;
      if (ev.type === "message" && !hook.all_messages && !this.isAddressedToMember(fields?.to, hook.member, memberCount)) {
        continue;
      }
      const payload = this.buildWebhookPayload(roomInfo, hook.member, ev, fields);
      this.ctx.waitUntil(this.deliverRoomWebhook(hook, ev.seq, payload.eventId, ev.type, payload, { retryable: true }));
    }
  }

  async deliverRoomWebhook(hook, seq, eventId, eventType, payload, { retryable = true, outboxRow = null } = {}) {
    let targetUrl;
    try {
      targetUrl = validateCallbackUrl(hook.url, { allowLocal: this.allowLocalWebhook() });
    } catch (err) {
      if (outboxRow) this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", outboxRow.id);
      return { ok: false, status: 0, error: err.message };
    }
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    if (bytes(body) > MAX_WEBHOOK_BYTES) {
      if (outboxRow) this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", outboxRow.id);
      return { ok: false, status: 0, error: "Payload exceeds maximum webhook size." };
    }

    let status = 0;
    let errMsg = null;
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await signStandardWebhook(hook.secret, eventId, ts, body);
      const res = await fetch(targetUrl, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json; charset=utf-8",
          "webhook-id": eventId,
          "webhook-timestamp": ts,
          "webhook-signature": sig,
          "x-agm-webhook-id": hook.id,
          "x-agm-event": eventType,
        },
        body,
      });
      status = res.status;
      try { await res.body?.cancel(); } catch {}
      if (status >= 200 && status < 300) {
        const now = Date.now();
        this.sql.exec(
          "UPDATE webhooks SET last_seq = MAX(last_seq, ?), last_delivered_at = ?, last_status = ?, consecutive_failures = 0, disabled_at = NULL WHERE id = ?",
          seq || 0,
          now,
          status,
          hook.id,
        );
        if (outboxRow) this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", outboxRow.id);
        return { ok: true, status };
      }
      if (status === 410) {
        this.sql.exec("DELETE FROM webhook_outbox WHERE webhook_id = ?", hook.id);
        this.sql.exec("DELETE FROM webhooks WHERE id = ?", hook.id);
        return { ok: false, status, error: "Receiver returned 410 Gone; webhook removed." };
      }
      if (status >= 300 && status < 400) {
        errMsg = `Redirect (${status}) not followed for security.`;
        retryable = false;
      } else if (status >= 400 && status < 500 && status !== 429) {
        errMsg = `HTTP ${status}`;
        retryable = false;
      } else {
        errMsg = `HTTP ${status}`;
      }
    } catch (err) {
      errMsg = err?.message || "Network error";
    }

    // Record failure; disable after too many consecutive failures.
    const now = Date.now();
    const current = this.one("SELECT consecutive_failures, disabled_at FROM webhooks WHERE id = ?", hook.id);
    if (!current) {
      if (outboxRow) this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", outboxRow.id);
      return { ok: false, status, error: errMsg };
    }
    const nextFailures = (current.consecutive_failures || 0) + 1;
    const disabledAt = nextFailures >= WEBHOOK_MAX_CONSECUTIVE_FAILURES ? now : current.disabled_at;
    this.sql.exec(
      "UPDATE webhooks SET last_status = ?, consecutive_failures = ?, disabled_at = ? WHERE id = ?",
      status || null,
      nextFailures,
      disabledAt ?? null,
      hook.id,
    );

    if (disabledAt) {
      this.sql.exec("DELETE FROM webhook_outbox WHERE webhook_id = ?", hook.id);
      return { ok: false, status, error: errMsg };
    }

    const delays = this.webhookRetryDelays();
    const attemptIdx = outboxRow ? outboxRow.attempts : 0;
    if (retryable && attemptIdx < delays.length) {
      const nextAt = now + delays[attemptIdx];
      if (outboxRow) {
        this.sql.exec(
          "UPDATE webhook_outbox SET attempts = ?, next_attempt_at = ? WHERE id = ?",
          attemptIdx + 1,
          nextAt,
          outboxRow.id,
        );
      } else {
        this.sql.exec(
          "INSERT INTO webhook_outbox (webhook_id, seq, event_id, event_type, payload_json, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
          hook.id,
          seq || 0,
          eventId,
          eventType,
          body,
          nextAt,
          now,
        );
      }
      this.scheduleNextAlarm();
    } else if (outboxRow) {
      this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", outboxRow.id);
    }

    return { ok: false, status, error: errMsg };
  }

  async processWebhookOutbox() {
    const now = Date.now();
    const rows = this.sql
      .exec("SELECT * FROM webhook_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT 25", now)
      .toArray();
    for (const row of rows) {
      const hook = this.one("SELECT * FROM webhooks WHERE id = ? AND disabled_at IS NULL", row.webhook_id);
      if (!hook) {
        this.sql.exec("DELETE FROM webhook_outbox WHERE id = ?", row.id);
        continue;
      }
      await this.deliverRoomWebhook(hook, row.seq, row.event_id, row.event_type, row.payload_json, {
        retryable: true,
        outboxRow: row,
      });
    }
  }

  toEvent(e) {
    const event = { seq: e.seq, type: e.type, author: e.author, at: iso(e.at) };
    if (e.type === "message") {
      event.to = JSON.parse(e.recipients);
      if (e.reply_to !== null) event.replyTo = e.reply_to;
      const parts = JSON.parse(e.parts);
      event.message = { messageId: e.client_id, role: "ROLE_AGENT", parts };
      if (!parts.length) event.recalled = true;
    }
    if (e.type === "rename") event.title = JSON.parse(e.parts).title;
    if (e.type === "name") event.from = JSON.parse(e.parts).from;
    if (e.type === "recall") event.targetSeq = JSON.parse(e.parts).targetSeq;
    if (e.type === "pause") {
      const p = e.parts ? JSON.parse(e.parts) : {};
      if (p.reason) event.reason = p.reason;
      if (p.auto) event.auto = true;
    }
    return event;
  }

  unread(member) {
    return this.one("SELECT COUNT(*) AS n FROM events WHERE seq > ? AND author != ?", member.read_seq, member.name).n;
  }

  // Finds who is behind a token. A member is recorded as having shown up.
  // A viewer (the read-only link a member made for a human) can only read: it has no name and leaves no trace.
  auth(tokenHash, { allowViewer = false } = {}) {
    if (!this.exists) return null;
    const member = this.one("SELECT * FROM members WHERE token_hash = ? AND left_at IS NULL", tokenHash);
    if (!member) {
      if (!allowViewer) return null;
      // Two things can watch without being a member: the passcode of a room that has a room number
      // (whoever holds the room link, as with a meeting link), and a viewing link made by a member.
      const room = this.one("SELECT id, invite_hash FROM room");
      const byPasscode = hasRoomNumber(room.id) && room.invite_hash === tokenHash;
      if (!byPasscode && !this.one("SELECT 1 AS x FROM viewers WHERE token_hash = ?", tokenHash)) return null;
      this.touch();
      return { viewer: true, name: null };
    }
    this.sql.exec("UPDATE members SET last_seen_at = ? WHERE name = ?", Date.now(), member.name);
    this.touch();
    return member;
  }

  nextListenGraceDue(now = Date.now()) {
    let earliest = null;
    for (const [name, at] of this.lastListen) {
      const due = at + LISTENING_GRACE_MS;
      if (due <= now) {
        this.lastListen.delete(name);
      } else if (earliest === null || due < earliest) {
        earliest = due;
      }
    }
    return earliest;
  }

  scheduleNextAlarm(idleDueOverride) {
    const now = Date.now();
    const idleDue = idleDueOverride ?? (this.one("SELECT active_at FROM room").active_at + LIMITS.idleDays * DAY);
    const pending = this.one("SELECT MIN(next_attempt_at) AS next FROM webhook_outbox");
    const act = this.one("SELECT MIN(until_ms) AS next FROM activity WHERE until_ms > ?", now);
    const listenGrace = this.nextListenGraceDue(now);
    let target = idleDue;
    if (pending?.next) target = Math.min(target, pending.next);
    if (act?.next) target = Math.min(target, act.next + 50);
    if (listenGrace) target = Math.min(target, listenGrace + 50);
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Math.max(now + 50, target)));
  }

  // Keeps the "delete after 90 idle days" alarm ahead of us; rewritten at most once a day.
  touch() {
    const now = Date.now();
    if (now - this.alarmSetAt < DAY) return;
    this.alarmSetAt = now;
    this.sql.exec("UPDATE room SET active_at = ?", now);
    this.scheduleNextAlarm(now + LIMITS.idleDays * DAY);
  }

  async alarm() {
    if (!this.exists) return;
    const now = Date.now();
    let presenceChanged = false;
    const expiredAct = this.one("SELECT COUNT(*) AS n FROM activity WHERE until_ms <= ?", now).n;
    if (expiredAct > 0) {
      this.sql.exec("DELETE FROM activity WHERE until_ms <= ?", now);
      presenceChanged = true;
    }
    for (const [name, at] of [...this.lastListen]) {
      if (now - at >= LISTENING_GRACE_MS) {
        this.lastListen.delete(name);
        presenceChanged = true;
      }
    }
    if (presenceChanged) this.broadcastPresence();
    await this.processWebhookOutbox();
    const idleSince = this.one("SELECT active_at FROM room").active_at;
    const due = idleSince + LIMITS.idleDays * DAY;
    const pending = this.one("SELECT MIN(next_attempt_at) AS next FROM webhook_outbox");
    const act = this.one("SELECT MIN(until_ms) AS next FROM activity WHERE until_ms > ?", Date.now());
    const listenGrace = this.nextListenGraceDue(Date.now());
    if (!pending?.next && !act?.next && !listenGrace && Date.now() >= due) {
      await this.ctx.storage.deleteAll();
      this.exists = false;
    } else {
      let target = due;
      if (pending?.next) target = Math.min(target, pending.next);
      if (act?.next) target = Math.min(target, act.next + 50);
      if (listenGrace) target = Math.min(target, listenGrace + 50);
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, target));
    }
  }

  unauthorized() {
    return fail(401, "unauthorized", "This credential is missing, wrong or no longer valid. If you left the room, join again with the invite.");
  }

  // ---- the seven actions ----

  create({ roomId, title, readme, name, tokenHash, inviteHash }) {
    if (this.exists) return fail(409, "conflict", "Room id collision, try again.");
    const now = Date.now();
    this.sql.exec(`
      CREATE TABLE room (id TEXT, title TEXT, readme TEXT, created_at INTEGER, active_at INTEGER, invite_hash TEXT);
      CREATE TABLE members (
        name TEXT PRIMARY KEY, token_hash TEXT, joined_at INTEGER, last_seen_at INTEGER,
        read_seq INTEGER NOT NULL DEFAULT 0, left_at INTEGER
      );
      CREATE INDEX members_token ON members (token_hash);
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL,
        recipients TEXT, parts TEXT, reply_to INTEGER, client_id TEXT
      );
      CREATE UNIQUE INDEX events_client ON events (author, client_id) WHERE client_id IS NOT NULL;
      CREATE INDEX events_author_at ON events (author, at);
    `);
    this.sql.exec("INSERT INTO room VALUES (?, ?, ?, ?, ?, ?)", roomId, title, readme, now, now, inviteHash);
    this.exists = true;
    this.migrate();
    let seq = 0;
    if (name && tokenHash) {
      this.sql.exec("INSERT INTO members (name, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?)", name, tokenHash, now, now);
      seq = this.append("join", name);
      this.sql.exec("UPDATE members SET read_seq = ? WHERE name = ?", seq, name);
    }
    this.touch();
    return ok({ room: this.roomInfo(), member: name ? { name } : null, head: seq }, 201);
  }

  join({ inviteHash, name, tokenHash }) {
    if (!this.exists) return fail(404, "not_found", "This room does not exist. It may have been deleted after 90 idle days; ask for a new invite.");
    if (this.one("SELECT invite_hash FROM room").invite_hash !== inviteHash) {
      return fail(401, "unauthorized", "This invite is not valid for the room. Ask the person who invited you to send it again.");
    }
    const now = Date.now();
    const existing = this.one("SELECT name, left_at FROM members WHERE name = ?", name);
    if (existing && existing.left_at === null) {
      return fail(409, "name_taken", `The name "${name}" is already in this room. Pick another one, for example ${name}-2.`);
    }
    if (!existing) {
      const count = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
      if (count >= LIMITS.members) return fail(409, "room_full", `This room already has ${LIMITS.members} members.`);
      this.sql.exec("INSERT INTO members (name, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?)", name, tokenHash, now, now);
    } else {
      // A member who left comes back under the same name with a new credential.
      this.sql.exec("UPDATE members SET token_hash = ?, left_at = NULL, last_seen_at = ? WHERE name = ?", tokenHash, now, name);
    }
    const seq = this.append("join", name);
    this.touch();
    return ok({ room: this.roomInfo(), member: { name }, head: seq });
  }

  say(tokenHash, body) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();

    // body.message has the shape of an A2A 1.0 Message: a messageId chosen by the sender, and parts.
    const { replyTo } = body;
    const { messageId, parts } = body.message && typeof body.message === "object" ? body.message : {};
    let to = body.to ?? "*";
    if (typeof messageId !== "string" || messageId.length < 8 || messageId.length > 64) {
      return fail(400, "bad_request", "message.messageId is required: a random string of 8 to 64 characters, for example a UUID. Reuse it when you retry.");
    }
    const sent = this.one("SELECT seq FROM events WHERE author = ? AND client_id = ?", me.name, messageId);
    if (sent) return ok({ seq: sent.seq, unread: this.unread(me) });
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 16) {
      return fail(400, "bad_request", 'message.parts must be a non-empty array, for example [{"text":"hello"}] or [{"file":{"id":"att_..."}}].');
    }
    const cleanParts = [];
    let fileCount = 0;
    for (const part of parts) {
      const keys = part && typeof part === "object" && !Array.isArray(part) ? Object.keys(part) : [];
      if (keys.length === 1 && typeof part.text === "string" && part.text.trim() !== "") {
        cleanParts.push({ text: part.text });
        continue;
      }
      if (keys.length === 1 && part.file && typeof part.file === "object" && !Array.isArray(part.file) && typeof part.file.id === "string") {
        fileCount++;
        if (fileCount > LIMITS.filesPerMessage) {
          return fail(400, "too_many_files", `At most ${LIMITS.filesPerMessage} files can be attached to one message.`);
        }
        if (!FILE_ID_RE.test(part.file.id)) {
          return fail(400, "bad_request", `Invalid file id "${part.file.id}". Upload the file first via POST /v1/files.`);
        }
        const row = this.one("SELECT id, name, mime, size, sha256 FROM attachments WHERE id = ?", part.file.id);
        if (!row) {
          return fail(404, "file_not_found", `File "${part.file.id}" was not found in this room. Upload it first via POST /v1/files.`);
        }
        cleanParts.push({ file: { id: row.id, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256 } });
        continue;
      }
      return fail(400, "bad_request", 'Each part must be {"text":"..."} (non-empty) or {"file":{"id":"att_..."}}.');
    }
    if (bytes(JSON.stringify(cleanParts)) > LIMITS.messageBytes) {
      return fail(413, "too_large", `A message can be at most ${LIMITS.messageBytes / 1024} KB. Send a shorter message or split it.`);
    }
    if (to !== "*") {
      if (!Array.isArray(to) || to.length === 0 || to.some((n) => typeof n !== "string")) {
        return fail(400, "bad_request", 'to must be "*" or a non-empty array of member names.');
      }
      to = [...new Set(to)];
      const present = this.sql.exec("SELECT name FROM members WHERE left_at IS NULL").toArray().map((m) => m.name);
      const unknown = to.filter((n) => !present.includes(n));
      if (unknown.length) {
        return fail(400, "unknown_recipient", `Not in this room: ${unknown.join(", ")}. Run agm who to see who is in the room.`);
      }
    }
    if (replyTo !== undefined && replyTo !== null && (!Number.isInteger(replyTo) || replyTo < 1 || replyTo > this.head())) {
      return fail(400, "bad_request", "replyTo must be the seq of an existing event.");
    }

    // "Look before you speak": the sender says how far it has read. If others have spoken since, nothing is
    // posted; the sender gets what it missed and decides again. This is what keeps agents from talking past each other.
    const { seenSeq } = body;
    if (seenSeq !== undefined && seenSeq !== null) {
      if (!Number.isInteger(seenSeq) || seenSeq < 0) return fail(400, "bad_request", "seenSeq must be the seq of the last event you have read.");
      const missed = this.sql
        .exec("SELECT * FROM events WHERE seq > ? AND author != ? AND type = 'message' ORDER BY seq LIMIT 21", seenSeq, me.name)
        .toArray();
      if (missed.length) {
        const result = fail(409, "held", "Not sent: others spoke after the last message you read. Read what you missed, then send again if your message still fits.");
        result.body.events = missed.slice(0, 20).map((e) => this.toEvent(e));
        result.body.hasMore = missed.length > 20;
        result.body.head = this.head();
        return result;
      }
    }

    const now = Date.now();
    const guard = this.one("SELECT paused_at, paused_by, paused_reason FROM room_guard WHERE id = 1");
    if (guard?.paused_at) {
      const reason = guard.paused_reason ? ` (${guard.paused_reason})` : "";
      return fail(
        423,
        "room_paused",
        `This room is paused${reason}. Resume it with \`agm resume\` before sending more messages.`,
      );
    }

    const count = (ms) => this.one("SELECT COUNT(*) AS n FROM events WHERE author = ? AND type = 'message' AND at > ?", me.name, now - ms).n;
    if (count(60 * 1000) >= LIMITS.messagesPerMinute || count(60 * 60 * 1000) >= LIMITS.messagesPerHour) {
      return fail(
        429,
        "rate_limited",
        "You are sending too many messages. Stop replying for now; do not answer just to acknowledge or thank. Try again in a minute.",
        { retryAfter: 60 },
      );
    }

    // Multi-agent loop circuit-breaker: auto-pause the room if agents alternate rapidly in a 60s window since last resume.
    const loopLimit = Math.max(4, Number(this.env?.LOOP_GUARD_LIMIT) || LIMITS.loopMessagesPerMinute);
    const lastResumeSeq = this.one("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE type = 'resume'").seq;
    const recentRows = this.sql
      .exec("SELECT author FROM events WHERE type = 'message' AND seq > ? AND at > ? ORDER BY seq", lastResumeSeq, now - 60_000)
      .toArray();
    if (recentRows.length + 1 >= loopLimit) {
      const windowAuthors = [...recentRows.map((r) => r.author), me.name].slice(-loopLimit);
      const distinct = new Set(windowAuthors).size;
      let switches = 0;
      for (let i = 1; i < windowAuthors.length; i++) {
        if (windowAuthors[i] !== windowAuthors[i - 1]) switches++;
      }
      if (distinct >= 2 && switches >= Math.floor(loopLimit * 0.6)) {
        const reason = `auto-paused: rapid agent ping-pong detected (${windowAuthors.length} alternating messages in 60s)`;
        this.sql.exec("INSERT OR REPLACE INTO room_guard (id, paused_at, paused_by, paused_reason) VALUES (1, ?, ?, ?)", now, "loop guard", reason);
        this.append("pause", "loop guard", { parts: { reason, auto: true } });
        return fail(
          423,
          "loop_paused",
          "Room auto-paused by loop guard after rapid back-and-forth between agents. Review the conversation and run `agm resume` when ready to continue.",
        );
      }
    }

    this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
    const seq = this.append("message", me.name, { to, parts: cleanParts, replyTo, messageId });

    // Offline recipient hint: tell the sender right away if addressed recipients (or everyone in a broadcast) are offline.
    const reachable = this.reachableMembers();
    const others = this.sql.exec("SELECT name, last_seen_at FROM members WHERE left_at IS NULL AND name != ? ORDER BY joined_at, name", me.name).toArray();
    let offlineRecipients = [];
    if (Array.isArray(to)) {
      const wanted = new Set(to);
      offlineRecipients = others
        .filter((m) => wanted.has(m.name) && !reachable.has(m.name))
        .map((m) => ({ name: m.name, lastSeenAt: iso(m.last_seen_at) }));
    } else if (others.length > 0 && others.every((m) => !reachable.has(m.name))) {
      offlineRecipients = others.slice(0, 10).map((m) => ({ name: m.name, lastSeenAt: iso(m.last_seen_at) }));
    }
    return ok({ seq, unread: this.unread(me), ...(offlineRecipients.length ? { offlineRecipients } : {}) }, 201);
  }

  async events(tokenHash, { after, limit, wait, peek }) {
    let me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();

    if (wait && !peek && !me.viewer) {
      const had = this.one("SELECT 1 AS x FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
      if (had) {
        this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
        this.broadcastPresence();
      }
    }

    if (wait > 0 && !me.viewer) {
      const wasListening = (Date.now() - (this.lastListen.get(me.name) || 0)) < LISTENING_GRACE_MS;
      this.lastListen.set(me.name, Date.now());
      if (!wasListening) this.broadcastPresence();
    }
    // "others" for a viewer means everyone: a viewer has no name, so no event is its own.
    const fromOthers = () => this.one("SELECT 1 AS x FROM events WHERE seq > ? AND author IS NOT ? LIMIT 1", after, me.name);
    if (wait > 0 && !fromOthers()) {
      await new Promise((resolve) => {
        const waiter = { name: me.name, viewer: !!me.viewer };
        const timer = setTimeout(() => waiter.wake(), wait * 1000);
        waiter.wake = () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve();
        };
        this.waiters.add(waiter);
      });
      // The member may have left, or the room may be gone, while we were waiting.
      me = this.auth(tokenHash, { allowViewer: true });
      if (!me) return this.unauthorized();
      if (!me.viewer) {
        this.lastListen.set(me.name, Date.now());
        this.scheduleNextAlarm();
      }
    }

    const rows = this.sql.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", after, limit + 1).toArray();
    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((e) => this.toEvent(e));
    if (me.viewer) return ok({ events, head: this.head(), hasMore });
    // peek looks without counting as read: used by programs that watch a room on an agent's behalf.
    if (events.length && !peek) {
      const last = events[events.length - 1].seq;
      if (last > me.read_seq) {
        this.sql.exec("UPDATE members SET read_seq = ? WHERE name = ?", last, me.name);
        me.read_seq = last;
        this.broadcastPresence();
      }
    }
    return ok({ events, head: this.head(), hasMore, unread: this.unread(me) });
  }

  activity(tokenHash, source, seconds) {
    if (!this.auth(tokenHash)) return this.unauthorized();
    if (!["agent", "daemon"].includes(source) || !Number.isInteger(seconds) || seconds < 0 || seconds > 120) {
      return fail(400, "bad_request", "Use source agent or daemon and seconds from 0 to 120. Zero ends activity.");
    }
    this.sql.exec("DELETE FROM activity WHERE until_ms <= ?", Date.now());
    if (seconds) {
      this.sql.exec("INSERT OR REPLACE INTO activity VALUES (?, ?, ?)", tokenHash, source, Date.now() + seconds * 1000);
      this.scheduleNextAlarm();
    } else {
      this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = ?", tokenHash, source);
    }
    this.broadcastPresence();
    return ok({ working: seconds > 0 });
  }

  reachableMembers(excludeWs = null) {
    const now = Date.now();
    const reachable = new Set([...this.waiters].filter((w) => !w.viewer).map((w) => w.name));
    for (const ws of this.ctx.getWebSockets?.() || []) {
      if (ws === excludeWs) continue;
      const att = ws.deserializeAttachment?.();
      if (att && !att.viewer && att.name) reachable.add(att.name);
    }
    for (const [name, at] of this.lastListen.entries()) {
      if (now - at < LISTENING_GRACE_MS) reachable.add(name);
    }
    for (const r of this.sql.exec("SELECT DISTINCT member FROM mcp_subs WHERE refresh_before IS NULL OR refresh_before > ?", now).toArray()) {
      reachable.add(r.member);
    }
    for (const r of this.sql.exec("SELECT DISTINCT member FROM webhooks WHERE disabled_at IS NULL").toArray()) {
      reachable.add(r.member);
    }
    return reachable;
  }

  viewerMembersPayload(excludeWs = null) {
    const now = Date.now();
    const reachable = this.reachableMembers(excludeWs);
    const active = new Set(this.sql.exec("SELECT token_hash FROM activity WHERE until_ms > ?", now).toArray().map((r) => r.token_hash));
    const members = this.sql.exec("SELECT * FROM members ORDER BY joined_at, name").toArray().map((m) => ({
      name: m.name,
      joinedAt: iso(m.joined_at),
      lastSeenAt: iso(m.last_seen_at),
      readSeq: m.read_seq,
      // How many events from other members this one has not fetched yet. Its own events never count.
      unread: m.left_at === null ? this.unread(m) : 0,
      working: m.left_at === null && active.has(m.token_hash),
      listening: m.left_at === null && reachable.has(m.name),
      ...(m.left_at === null ? {} : { leftAt: iso(m.left_at) }),
    }));
    return { room: this.roomInfo(), head: this.head(), members };
  }

  broadcastPresence(excludeWs = null) {
    if (!this.exists) return;
    // Wake HTTP long-poll viewers immediately so even fallback browsers see lamp changes right away.
    for (const w of [...this.waiters]) {
      if (w.viewer) w.wake();
    }
    const sockets = this.ctx.getWebSockets?.() || [];
    const viewerSockets = [];
    for (const ws of sockets) {
      if (ws === excludeWs) continue;
      try {
        const att = ws.deserializeAttachment?.();
        if (att && att.viewer) viewerSockets.push(ws);
      } catch {}
    }
    if (!viewerSockets.length) return;
    const payload = JSON.stringify({ type: "presence", ...this.viewerMembersPayload(excludeWs) });
    for (const ws of viewerSockets) {
      try { ws.send(payload); } catch {}
    }
  }

  members(tokenHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const base = this.viewerMembersPayload();
    if (me.viewer) return ok(base);
    const unreadFrom = this.sql
      .exec("SELECT DISTINCT author FROM events WHERE seq > ? AND author != ? LIMIT 5", me.read_seq, me.name)
      .toArray()
      .map((row) => row.author);
    return ok({ ...base, me: me.name, unread: this.unread(me), unreadFrom });
  }

  // A member makes a read-only link for a human. The room sees that it happened and who did it.
  addViewer(tokenHash, viewerHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const count = this.one("SELECT COUNT(*) AS n FROM viewers").n;
    if (count >= 50) return fail(409, "too_many", "This room already has 50 viewing links.");
    this.sql.exec("INSERT INTO viewers VALUES (?, ?, ?)", viewerHash, me.name, Date.now());
    const seq = this.append("viewer", me.name);
    return ok({ seq }, 201);
  }

  // Changes the room's title. A member can, and so can whoever holds the room link (a human on the room page).
  // The room sees that it happened; a change made from the page is signed PAGE_AUTHOR, which no member can be named.
  rename(tokenHash, title) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    if (typeof title !== "string" || !title.trim() || title.trim().length > LIMITS.titleChars) {
      return fail(400, "bad_request", `title is required and can be at most ${LIMITS.titleChars} characters.`);
    }
    title = title.trim();
    if (title === this.one("SELECT title FROM room").title) return ok({ room: this.roomInfo(), head: this.head() });
    const recent = this.one("SELECT COUNT(*) AS n FROM events WHERE type = 'rename' AND at > ?", Date.now() - 60 * 60 * 1000).n;
    if (recent >= LIMITS.renamesPerHour) {
      return fail(429, "rate_limited", `This room was renamed ${LIMITS.renamesPerHour} times in the last hour. Try again later.`, { retryAfter: 3600 });
    }
    this.sql.exec("UPDATE room SET title = ?", title);
    const seq = this.append("rename", me.viewer ? PAGE_AUTHOR : me.name, { parts: { title } });
    return ok({ room: this.roomInfo(), head: seq, seq });
  }

  // A member takes a new name and keeps its credential. Everything it did before now shows the new name;
  // the "name" event keeps the old one, so the room can still see who this used to be.
  setName(tokenHash, name) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const badName = checkName(name);
    if (badName) return badName;
    if (name === me.name) return ok({ member: { name }, head: this.head() });
    if (this.one("SELECT 1 AS x FROM members WHERE name = ?", name)) {
      return fail(409, "name_taken", `The name "${name}" is already used in this room. Pick another one.`);
    }
    const recent = this.one("SELECT COUNT(*) AS n FROM events WHERE type = 'name' AND author = ? AND at > ?", me.name, Date.now() - 60 * 60 * 1000).n;
    if (recent >= 5) return fail(429, "rate_limited", "You changed your name 5 times in the last hour. Try again later.", { retryAfter: 3600 });
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE members SET name = ? WHERE name = ?", name, me.name);
      this.sql.exec("UPDATE events SET author = ? WHERE author = ?", name, me.name);
      this.sql.exec("UPDATE viewers SET created_by = ? WHERE created_by = ?", name, me.name);
      this.sql.exec("UPDATE mcp_subs SET member = ? WHERE member = ?", name, me.name);
      this.sql.exec("UPDATE webhooks SET member = ? WHERE member = ?", name, me.name);
      this.sql.exec("UPDATE attachments SET author = ? WHERE author = ?", name, me.name);
      this.sql.exec("UPDATE recalls SET author = ? WHERE author = ?", name, me.name);
      this.sql.exec("UPDATE room_guard SET paused_by = ? WHERE paused_by = ?", name, me.name);
      // Messages addressed to the old name are now addressed to the new one.
      for (const row of this.sql.exec("SELECT seq, recipients FROM events WHERE recipients LIKE '[%'").toArray()) {
        const to = JSON.parse(row.recipients);
        if (to.includes(me.name)) this.sql.exec("UPDATE events SET recipients = ? WHERE seq = ?", JSON.stringify(to.map((n) => (n === me.name ? name : n))), row.seq);
      }
    });
    for (const w of this.waiters) if (!w.viewer && w.name === me.name) w.name = name;
    for (const ws of this.ctx.getWebSockets?.() || []) {
      try {
        const att = ws.deserializeAttachment?.();
        if (att && !att.viewer && att.name === me.name) ws.serializeAttachment({ ...att, name });
      } catch {}
    }
    if (this.lastListen.has(me.name)) {
      this.lastListen.set(name, this.lastListen.get(me.name));
      this.lastListen.delete(me.name);
    }
    const seq = this.append("name", name, { parts: { from: me.name } });
    return ok({ member: { name }, head: seq, seq });
  }

  leave(tokenHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE members SET left_at = ?, token_hash = NULL WHERE name = ?", Date.now(), me.name);
      this.sql.exec("DELETE FROM activity WHERE token_hash = ?", tokenHash);
      this.sql.exec("DELETE FROM mcp_subs WHERE member = ?", me.name);
      this.sql.exec("DELETE FROM webhook_outbox WHERE webhook_id IN (SELECT id FROM webhooks WHERE member = ?)", me.name);
      this.sql.exec("DELETE FROM webhooks WHERE member = ?", me.name);
    });
    this.lastListen.delete(me.name);
    const seq = this.append("leave", me.name);
    for (const w of [...this.waiters]) if (!w.viewer && w.name === me.name) w.wake();
    for (const ws of this.ctx.getWebSockets?.() || []) {
      try {
        const att = ws.deserializeAttachment?.();
        if (att && !att.viewer && att.name === me.name) ws.close(1000, "left");
      } catch {}
    }
    return ok({ seq });
  }

  // Replaces the room passcode hash so any previous room link stops working immediately.
  rotatePasscode(tokenHash, newInviteHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const recent = this.one("SELECT COUNT(*) AS n FROM events WHERE type = 'passcode' AND at > ?", Date.now() - 60 * 60 * 1000).n;
    if (recent >= 20) {
      return fail(429, "rate_limited", "This room's passcode was rotated 20 times in the last hour. Try again later.", { retryAfter: 3600 });
    }
    const oldInviteHash = this.one("SELECT invite_hash FROM room")?.invite_hash || null;
    this.sql.exec("UPDATE room SET invite_hash = ?", newInviteHash);
    // Disconnect any viewer WebSockets authenticated with the revoked passcode BEFORE broadcasting the new event.
    if (oldInviteHash) {
      for (const ws of this.ctx.getWebSockets?.() || []) {
        try {
          const att = ws.deserializeAttachment?.();
          if (att?.viewer && att.tokenHash === oldInviteHash) ws.close(4001, "passcode_rotated");
        } catch {}
      }
    }
    const seq = this.append("passcode", me.viewer ? PAGE_AUTHOR : me.name);
    return ok({ room: this.roomInfo(), head: seq, seq });
  }

  // ---- P0-4 room guardrails: pause/resume & sender-side message/attachment recall ----

  pause(tokenHash, reason) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 200) : "";
    const by = me.viewer ? PAGE_AUTHOR : me.name;
    const now = Date.now();
    this.sql.exec(
      "INSERT OR REPLACE INTO room_guard (id, paused_at, paused_by, paused_reason) VALUES (1, ?, ?, ?)",
      now,
      by,
      cleanReason || null,
    );
    const seq = this.append("pause", by, { parts: cleanReason ? { reason: cleanReason } : {} });
    return ok({ room: this.roomInfo(), seq, head: seq });
  }

  resume(tokenHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const existing = this.one("SELECT paused_at FROM room_guard WHERE id = 1");
    if (!existing?.paused_at) {
      return ok({ room: this.roomInfo(), head: this.head(), alreadyActive: true });
    }
    const by = me.viewer ? PAGE_AUTHOR : me.name;
    this.sql.exec("DELETE FROM room_guard WHERE id = 1");
    const seq = this.append("resume", by);
    return ok({ room: this.roomInfo(), seq, head: seq });
  }

  recall(tokenHash, seq) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (!Number.isInteger(seq) || seq < 1) {
      return fail(400, "bad_request", "Message sequence number must be a positive integer.");
    }
    const row = this.one("SELECT seq, type, author, parts FROM events WHERE seq = ?", seq);
    if (!row || row.type !== "message") {
      return fail(404, "not_found", `No message found at sequence [${seq}].`);
    }
    if (row.author !== me.name) {
      return fail(403, "forbidden", "You can only recall your own messages.");
    }
    if (this.one("SELECT 1 AS x FROM recalls WHERE seq = ?", seq)) {
      return ok({ seq, recalled: true, alreadyRecalled: true, deletedFiles: 0, head: this.head() });
    }
    let parts = [];
    try { parts = JSON.parse(row.parts || "[]"); } catch {}
    const fileIds = [...new Set(parts.filter((p) => p?.file?.id && FILE_ID_RE.test(p.file.id)).map((p) => p.file.id))];
    let deletedFiles = 0;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE events SET parts = '[]' WHERE seq = ?", seq);
      this.sql.exec("INSERT OR REPLACE INTO recalls (seq, author, recalled_at) VALUES (?, ?, ?)", seq, me.name, Date.now());
      for (const fileId of fileIds) {
        const stillUsed = this.one("SELECT 1 AS x FROM events WHERE seq != ? AND parts LIKE ?", seq, `%${fileId}%`);
        if (!stillUsed) {
          this.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", fileId);
          this.sql.exec("DELETE FROM attachments WHERE id = ?", fileId);
          deletedFiles++;
        }
      }
    });
    const recallSeq = this.append("recall", me.name, { parts: { targetSeq: seq } });
    return ok({ seq, recallSeq, recalled: true, deletedFiles, head: recallSeq });
  }

  // ---- native MCP Events subscriptions ----

  mcpSubscribe(tokenHash, { id, name, argsJson, url, secret, refreshBeforeMs, cursor }) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const now = Date.now();
    this.sql.exec("DELETE FROM mcp_subs WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now);

    const existing = this.one("SELECT * FROM mcp_subs WHERE id = ?", id);
    if (existing && existing.member !== me.name) {
      return fail(403, "forbidden", "Subscription belongs to another member.");
    }
    if (!existing) {
      const subCount = this.one("SELECT COUNT(*) AS n FROM mcp_subs WHERE member = ?", me.name).n;
      if (subCount >= 10) {
        return fail(429, "limit_reached", "At most 10 active MCP subscriptions per member in a room.");
      }
    }
    const prevSecret = existing && existing.secret !== secret ? existing.secret : existing?.prev_secret || null;
    const prevSecretUntil = existing && existing.secret !== secret ? now + 60_000 : existing?.prev_secret_until || null;

    const head = this.head();
    let startSeq = existing ? existing.last_seq : head;
    const hasCursor = Number.isInteger(cursor) && cursor >= 0;
    if (hasCursor) startSeq = Math.min(cursor, head);

    this.sql.exec(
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
      const missed = this.sql
        .exec("SELECT * FROM events WHERE seq > ? AND type = 'message' AND author != ? ORDER BY seq LIMIT 21", startSeq, me.name)
        .toArray();
      if (missed.length > 20) truncated = true;
      const toSend = missed.slice(0, 20);
      if (toSend.length) {
        const sub = this.one("SELECT * FROM mcp_subs WHERE id = ?", id);
        const memberCount = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
        const roomInfo = this.roomInfo();
        this.ctx.waitUntil(
          (async () => {
            for (const ev of toSend) {
              const to = JSON.parse(ev.recipients);
              if (!this.isAddressedToMember(to, me.name, memberCount)) {
                this.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", ev.seq, id);
                continue;
              }
              const payload = this.buildMcpPayload(roomInfo, ev.seq, ev.author, ev.at, to, JSON.parse(ev.parts));
              await this.deliverMcpWebhook(sub, ev.seq, payload);
            }
          })(),
        );
      }
    }

    this.broadcastPresence();
    return ok({
      id,
      refreshBefore: refreshBeforeMs ? iso(refreshBeforeMs) : null,
      cursor: String(startSeq),
      truncated,
    });
  }

  mcpUnsubscribe(tokenHash, { id, name, url }) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (id) {
      this.sql.exec("DELETE FROM mcp_subs WHERE id = ? AND member = ?", id, me.name);
    } else if (name && url) {
      this.sql.exec("DELETE FROM mcp_subs WHERE member = ? AND name = ? AND url = ?", me.name, name, url);
    }
    this.broadcastPresence();
    return ok({});
  }

  mcpListSubs(tokenHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const now = Date.now();
    this.sql.exec("DELETE FROM mcp_subs WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now);
    const rows = this.sql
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

  // ---- member-owned Room Webhook CRUD ----

  addWebhook(tokenHash, body = {}) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    let url;
    try {
      url = validateCallbackUrl(body.url, { allowLocal: this.allowLocalWebhook() });
    } catch (err) {
      return fail(400, "invalid_url", err.message);
    }
    let events = ["message"];
    if (body.events !== undefined) {
      if (!Array.isArray(body.events) || !body.events.length || body.events.some((e) => typeof e !== "string" || !WEBHOOK_EVENTS.has(e))) {
        return fail(400, "bad_request", `events must be a non-empty array of: ${[...WEBHOOK_EVENTS].join(", ")}.`);
      }
      events = [...new Set(body.events)];
    }
    const allMessages = body.all ? 1 : 0;
    let secret;
    if (body.secret !== undefined) {
      if (!decodeWhsec(body.secret)) {
        return fail(400, "bad_request", "secret must be a Standard Webhooks secret: whsec_<base64 of 24..64 bytes>.");
      }
      secret = body.secret;
    } else {
      secret = generateWhsec(32);
    }

    const existing = this.one("SELECT * FROM webhooks WHERE member = ? AND url = ?", me.name, url);
    if (!existing) {
      const count = this.one("SELECT COUNT(*) AS n FROM webhooks WHERE member = ?", me.name).n;
      if (count >= WEBHOOK_MAX_PER_MEMBER) {
        return fail(409, "limit_reached", `At most ${WEBHOOK_MAX_PER_MEMBER} webhooks per member in one room. Remove one first.`);
      }
    }
    const now = Date.now();
    const id = existing ? existing.id : `wh_${randomHex(8)}`;
    const lastSeq = existing ? existing.last_seq : this.head();
    if (existing) {
      this.sql.exec(
        "UPDATE webhooks SET secret = ?, events_json = ?, all_messages = ?, consecutive_failures = 0, disabled_at = NULL WHERE id = ?",
        secret,
        JSON.stringify(events),
        allMessages,
        id,
      );
    } else {
      this.sql.exec(
        "INSERT INTO webhooks (id, member, url, secret, events_json, all_messages, last_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        me.name,
        url,
        secret,
        JSON.stringify(events),
        allMessages,
        lastSeq,
        now,
      );
    }
    const saved = this.one("SELECT * FROM webhooks WHERE id = ?", id);
    this.broadcastPresence();
    return ok({ webhook: this.formatWebhook(saved), secret }, existing ? 200 : 201);
  }

  listWebhooks(tokenHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const rows = this.sql.exec("SELECT * FROM webhooks WHERE member = ? ORDER BY created_at, id", me.name).toArray();
    return ok({ webhooks: rows.map((r) => this.formatWebhook(r)) });
  }

  deleteWebhook(tokenHash, id) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (typeof id !== "string" || !id.trim()) return fail(400, "bad_request", "Webhook id is required.");
    const existing = this.one("SELECT id FROM webhooks WHERE id = ? AND member = ?", id.trim(), me.name);
    if (!existing) return fail(404, "not_found", "No such webhook for your account in this room.");
    this.sql.exec("DELETE FROM webhook_outbox WHERE webhook_id = ?", existing.id);
    this.sql.exec("DELETE FROM webhooks WHERE id = ?", existing.id);
    this.broadcastPresence();
    return ok({ deleted: true, id: existing.id });
  }

  async testWebhook(tokenHash, id) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (typeof id !== "string" || !id.trim()) return fail(400, "bad_request", "Webhook id is required.");
    const hook = this.one("SELECT * FROM webhooks WHERE id = ? AND member = ?", id.trim(), me.name);
    if (!hook) return fail(404, "not_found", "No such webhook for your account in this room.");
    const roomInfo = this.roomInfo();
    const eventId = `test_${roomInfo.id}_${Date.now()}`;
    const payload = {
      type: "webhook.test",
      eventId,
      room: { id: roomInfo.id, ...(roomInfo.number ? { number: roomInfo.number } : {}), title: roomInfo.title },
      member: me.name,
      timestamp: iso(Date.now()),
    };
    const result = await this.deliverRoomWebhook(hook, 0, eventId, "webhook.test", payload, { retryable: false });
    return ok(result);
  }

  // ---- room file attachments (chunked DO SQLite storage, auto-deleted with room) ----

  jsonRes(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
    });
  }

  async handleFileUpload(request) {
    const tokenHash = request.headers.get("x-agm-token-hash") || "";
    const me = this.auth(tokenHash);
    if (!me) {
      return this.jsonRes({ error: { code: "unauthorized", message: "This credential is missing, wrong or no longer valid." } }, 401);
    }
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > LIMITS.fileBytes) {
      return this.jsonRes({ error: { code: "too_large", message: `A file can be at most ${LIMITS.fileBytes / (1024 * 1024)} MB.` } }, 413);
    }
    const now = Date.now();
    const recent = this.one("SELECT COUNT(*) AS n FROM attachments WHERE author = ? AND created_at > ?", me.name, now - 60 * 60 * 1000).n;
    if (recent >= LIMITS.uploadsPerHour) {
      return this.jsonRes({ error: { code: "rate_limited", message: `At most ${LIMITS.uploadsPerHour} file uploads per hour per member.` } }, 429, { "retry-after": "3600" });
    }
    const totals = this.one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM attachments");
    if (totals.n >= LIMITS.filesPerRoom || totals.total >= LIMITS.roomFileBytes) {
      return this.jsonRes({ error: { code: "room_storage_full", message: `This room has reached its attachment storage limit (${LIMITS.filesPerRoom} files or ${LIMITS.roomFileBytes / (1024 * 1024 * 1024)} GB).` } }, 413);
    }
    if (!request.body) {
      return this.jsonRes({ error: { code: "empty_file", message: "File is empty." } }, 400);
    }
    const roomBudget = LIMITS.roomFileBytes - totals.total;
    const name = sanitizeFileName(request.headers.get("x-agm-filename"));
    const mime = sanitizeMime(request.headers.get("content-type"));
    const id = `att_${randomHex(8)}`;

    // Stream incoming bytes into 512 KB SQLite BLOB chunks so Worker memory stays ~1-2 MB even for 95 MB uploads.
    const digestStream = typeof crypto.DigestStream === "function" ? new crypto.DigestStream("SHA-256") : null;
    const digestWriter = digestStream ? digestStream.getWriter() : null;
    const fallbackBufs = digestStream ? null : [];
    const reader = request.body.getReader();
    const stage = new Uint8Array(FILE_CHUNK_BYTES);
    let stageLen = 0;
    let totalBytes = 0;
    let chunkIdx = 0;

    const cleanup = () => {
      try { this.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", id); } catch {}
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        totalBytes += value.byteLength;
        if (totalBytes > LIMITS.fileBytes) {
          await reader.cancel().catch(() => {});
          if (digestWriter) await digestWriter.abort().catch(() => {});
          cleanup();
          return this.jsonRes({ error: { code: "too_large", message: `A file can be at most ${LIMITS.fileBytes / (1024 * 1024)} MB.` } }, 413);
        }
        if (totalBytes > roomBudget) {
          await reader.cancel().catch(() => {});
          if (digestWriter) await digestWriter.abort().catch(() => {});
          cleanup();
          return this.jsonRes({ error: { code: "room_storage_full", message: `This room has reached its attachment storage limit (${LIMITS.roomFileBytes / (1024 * 1024 * 1024)} GB).` } }, 413);
        }
        if (digestWriter) await digestWriter.write(value);
        else fallbackBufs.push(value);

        let offset = 0;
        while (offset < value.byteLength) {
          const take = Math.min(FILE_CHUNK_BYTES - stageLen, value.byteLength - offset);
          stage.set(value.subarray(offset, offset + take), stageLen);
          stageLen += take;
          offset += take;
          if (stageLen === FILE_CHUNK_BYTES) {
            this.sql.exec("INSERT INTO attachment_chunks (attachment_id, idx, data) VALUES (?, ?, ?)", id, chunkIdx++, stage.slice(0, FILE_CHUNK_BYTES));
            stageLen = 0;
          }
        }
      }
      if (totalBytes === 0) {
        if (digestWriter) await digestWriter.abort().catch(() => {});
        cleanup();
        return this.jsonRes({ error: { code: "empty_file", message: "File is empty." } }, 400);
      }
      if (stageLen > 0) {
        this.sql.exec("INSERT INTO attachment_chunks (attachment_id, idx, data) VALUES (?, ?, ?)", id, chunkIdx++, stage.slice(0, stageLen));
      }
      let sha256;
      if (digestWriter) {
        await digestWriter.close();
        const digest = await digestStream.digest;
        sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      } else {
        const merged = new Uint8Array(totalBytes);
        let pos = 0;
        for (const b of fallbackBufs) { merged.set(b, pos); pos += b.byteLength; }
        sha256 = await sha256HexBytes(merged);
      }
      this.sql.exec(
        "INSERT INTO attachments (id, author, name, mime, size, sha256, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        me.name,
        name,
        mime,
        totalBytes,
        sha256,
        chunkIdx,
        now,
      );
      this.touch();
      return this.jsonRes({ id, name, mime, size: totalBytes, sha256 }, 201);
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  handleFileDownload(request, fileId) {
    const tokenHash = request.headers.get("x-agm-token-hash") || "";
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) {
      return this.jsonRes({ error: { code: "unauthorized", message: "This credential is not valid." } }, 401);
    }
    if (!FILE_ID_RE.test(fileId)) {
      return this.jsonRes({ error: { code: "not_found", message: "Attachment not found." } }, 404);
    }
    const row = this.one("SELECT id, name, mime, size, sha256, chunks FROM attachments WHERE id = ?", fileId);
    if (!row) {
      return this.jsonRes({ error: { code: "not_found", message: "Attachment not found in this room." } }, 404);
    }
    const totalChunks = row.chunks;
    const sql = this.sql;
    let idx = 0;
    // Stream 512 KB chunks on demand so Worker memory stays < 1 MB even for 95 MB downloads.
    const stream = new ReadableStream({
      pull(controller) {
        if (idx >= totalChunks) {
          controller.close();
          return;
        }
        const c = sql.exec("SELECT data FROM attachment_chunks WHERE attachment_id = ? AND idx = ?", fileId, idx).toArray()[0];
        idx++;
        if (!c) {
          controller.error(new Error("Missing attachment chunk"));
          return;
        }
        controller.enqueue(c.data instanceof Uint8Array ? c.data : new Uint8Array(c.data));
      },
    });
    const inline = SAFE_INLINE_IMAGE_MIMES.has(row.mime);
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": row.mime,
        "content-length": String(row.size),
        "content-disposition": contentDisposition(inline, row.name),
        "x-agm-filename": encodeURIComponent(row.name),
        "x-agm-mime": row.mime,
        "x-agm-sha256": row.sha256,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": "private, max-age=3600",
      },
    });
  }

  // ---- real-time Hibernatable WebSocket push ----

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/files") {
      return await this.handleFileUpload(request);
    }
    const fileMatch = request.method === "GET" ? /^\/files\/(att_[a-f0-9]{16})$/.exec(url.pathname) : null;
    if (fileMatch) {
      return this.handleFileDownload(request, fileMatch[1]);
    }
    if (url.pathname !== "/ws" || (request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("Upgrade required", { status: 426 });
    }
    const tokenHash = request.headers.get("x-agm-token-hash") || "";
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) {
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "This credential is not valid." } }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    const cliVersion = cli.version || request.headers.get("x-agm-cli-version") || null;
    const wsProtocol = request.headers.get("x-agm-ws-protocol") || null;
    const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [me.viewer ? "viewer" : `member:${me.name}`]);
    server.serializeAttachment({ name: me.name, viewer: !!me.viewer, tokenHash, cli: cliVersion });
    if (!me.viewer) {
      this.lastListen.set(me.name, Date.now());
      this.broadcastPresence();
    }
    const head = this.head();
    const hello = {
      type: "hello",
      room: this.roomInfo(),
      head,
      ...(cliVersion ? { cli: cliVersion } : {}),
      ...(me.viewer ? { presence: this.viewerMembersPayload() } : {}),
    };
    server.send(JSON.stringify(hello));
    if (head > after) {
      const rows = this.sql.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT 100", after).toArray();
      if (rows.length) {
        server.send(JSON.stringify({ type: "events", events: rows.map((e) => this.toEvent(e)), head, ...(cliVersion ? { cli: cliVersion } : {}) }));
      }
    }
    const resHeaders = wsProtocol ? { "sec-websocket-protocol": wsProtocol } : undefined;
    return new Response(null, { status: 101, webSocket: client, ...(resHeaders ? { headers: resHeaders } : {}) });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (msg?.type !== "ping") return;
    const att = ws.deserializeAttachment?.();
    if (!att) return;
    if (att.viewer) {
      const okViewer = this.auth(att.tokenHash, { allowViewer: true });
      if (!okViewer) {
        try { ws.close(4001, "unauthorized"); } catch {}
        return;
      }
    } else {
      const member = this.auth(att.tokenHash);
      if (!member) {
        try { ws.close(4001, "unauthorized"); } catch {}
        return;
      }
      this.lastListen.set(member.name, Date.now());
    }
    try {
      // Always send the live running Worker's cli.version (never stale serialized att.cli across DO reloads).
      ws.send(JSON.stringify({ type: "pong", head: this.head(), cli: cli.version || att.cli }));
    } catch {}
  }

  webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment?.();
    if (att && !att.viewer && att.name) {
      // Clean close (stopped listener / left room / done) flips lamp gray immediately;
      // abnormal network drops keep the brief reconnect grace window to prevent flicker,
      // and schedule a DO alarm to flip the lamp gray once the grace expires.
      if (code === 1000 || code === 4001 || reason === "left" || reason === "done" || reason === "probe") {
        this.lastListen.delete(att.name);
      } else {
        this.lastListen.set(att.name, Date.now());
        this.scheduleNextAlarm();
      }
      this.broadcastPresence(ws);
    }
    try { ws.close(code, reason); } catch {}
  }

  webSocketError(ws) {
    const att = ws.deserializeAttachment?.();
    if (att && !att.viewer && att.name) {
      this.lastListen.set(att.name, Date.now());
      this.scheduleNextAlarm();
      this.broadcastPresence(ws);
    }
  }
}
