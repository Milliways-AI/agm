// One Durable Object per room. Implements docs/protocol-haitao-20261124.md: the event log, the members and waiting.
import { DurableObject } from "cloudflare:workers";
import { signStandardWebhook, validateCallbackUrl } from "./mcp-crypto.js";

const MAX_MCP_EVENT_BYTES = 256 * 1024;

export const PROTOCOL = "0.9";
export const LIMITS = {
  messageBytes: 64 * 1024,
  titleChars: 200,
  readmeBytes: 16 * 1024,
  members: 100,
  waitSeconds: 50,
  eventsPerRead: 200,
  messagesPerMinute: 30,
  messagesPerHour: 300,
  roomsPerHour: 20,
  renamesPerHour: 20,
  wrongTriesPerHour: 30,
  idleDays: 90,
};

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
    // Push live to connected WebSocket listeners (survives Durable Object hibernation).
    const sockets = this.ctx.getWebSockets?.() || [];
    if (sockets.length) {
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
      const payload = JSON.stringify({ type: "events", events: [ev], head: row.seq });
      for (const ws of sockets) {
        try {
          const att = ws.deserializeAttachment?.();
          if (!att || (!att.viewer && att.name === author)) continue;
          ws.send(payload);
        } catch {
          // closed socket; cleaned up by runtime
        }
      }
    }
    if (type === "message") {
      this.scheduleMcpDelivery(row.seq, author, now, fields);
    }
    return row.seq;
  }

  isAddressedToMember(to, targetMember, memberCount) {
    if (Array.isArray(to)) return to.includes(targetMember);
    if (to === "*" || to === undefined) return memberCount <= 2;
    return to === targetMember;
  }

  buildMcpPayload(roomInfo, seq, author, atMs, to, parts) {
    const text = (parts || []).map((p) => p.text || "").join("\n").slice(0, 12000);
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
        if (res.status >= 300 && res.status < 400) {
          return false;
        }
        if (res.ok) {
          this.sql.exec("UPDATE mcp_subs SET last_seq = MAX(last_seq, ?) WHERE id = ?", seq, sub.id);
          return true;
        }
        if (res.status === 410) {
          this.sql.exec("DELETE FROM mcp_subs WHERE id = ?", sub.id);
          return false;
        }
        if (res.status === 413 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
          return false;
        }
      } catch {
        // Retry once on transient error
      }
    }
    return false;
  }

  toEvent(e) {
    const event = { seq: e.seq, type: e.type, author: e.author, at: iso(e.at) };
    if (e.type === "message") {
      event.to = JSON.parse(e.recipients);
      if (e.reply_to !== null) event.replyTo = e.reply_to;
      event.message = { messageId: e.client_id, role: "ROLE_AGENT", parts: JSON.parse(e.parts) };
    }
    if (e.type === "rename") event.title = JSON.parse(e.parts).title;
    if (e.type === "name") event.from = JSON.parse(e.parts).from;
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

  // Keeps the "delete after 90 idle days" alarm ahead of us; rewritten at most once a day.
  touch() {
    const now = Date.now();
    if (now - this.alarmSetAt < DAY) return;
    this.alarmSetAt = now;
    this.sql.exec("UPDATE room SET active_at = ?", now);
    this.ctx.waitUntil(this.ctx.storage.setAlarm(now + LIMITS.idleDays * DAY));
  }

  async alarm() {
    if (!this.exists) return;
    const idleSince = this.one("SELECT active_at FROM room").active_at;
    const due = idleSince + LIMITS.idleDays * DAY;
    if (Date.now() >= due) {
      await this.ctx.storage.deleteAll();
      this.exists = false;
    } else {
      await this.ctx.storage.setAlarm(due);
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
      return fail(400, "bad_request", 'message.parts must be a non-empty array, for example [{"text":"hello"}].');
    }
    for (const part of parts) {
      const keys = part && typeof part === "object" ? Object.keys(part) : [];
      if (keys.length !== 1 || typeof part.text !== "string" || part.text.trim() === "") {
        return fail(400, "bad_request", 'This server only accepts text parts of the form {"text":"..."} with non-empty text.');
      }
    }
    if (bytes(JSON.stringify(parts)) > LIMITS.messageBytes) {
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
    const count = (ms) => this.one("SELECT COUNT(*) AS n FROM events WHERE author = ? AND type = 'message' AND at > ?", me.name, now - ms).n;
    if (count(60 * 1000) >= LIMITS.messagesPerMinute || count(60 * 60 * 1000) >= LIMITS.messagesPerHour) {
      return fail(
        429,
        "rate_limited",
        "You are sending too many messages. Stop replying for now; do not answer just to acknowledge or thank. Try again in a minute.",
        { retryAfter: 60 },
      );
    }

    this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
    const seq = this.append("message", me.name, { to, parts, replyTo, messageId });
    return ok({ seq, unread: this.unread(me) }, 201);
  }

  async events(tokenHash, { after, limit, wait, peek }) {
    let me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();

    if (wait && !peek && !me.viewer) {
      this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
    }

    if (wait > 0 && !me.viewer) this.lastListen.set(me.name, Date.now());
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
      if (!me.viewer) this.lastListen.set(me.name, Date.now());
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
    } else {
      this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = ?", tokenHash, source);
    }
    return ok({ working: seconds > 0 });
  }

  members(tokenHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const listening = new Set([...this.waiters].filter((w) => !w.viewer).map((w) => w.name));
    for (const ws of this.ctx.getWebSockets?.() || []) {
      const att = ws.deserializeAttachment?.();
      if (att && !att.viewer && att.name) listening.add(att.name);
    }
    const now = Date.now();
    const mcpListening = new Set(
      this.sql
        .exec("SELECT DISTINCT member FROM mcp_subs WHERE refresh_before IS NULL OR refresh_before > ?", now)
        .toArray()
        .map((r) => r.member),
    );
    const active = new Set(this.sql.exec("SELECT token_hash FROM activity WHERE until_ms > ?", now).toArray().map((r) => r.token_hash));
    const members = this.sql.exec("SELECT * FROM members ORDER BY joined_at, name").toArray().map((m) => ({
      name: m.name,
      joinedAt: iso(m.joined_at),
      lastSeenAt: iso(m.last_seen_at),
      readSeq: m.read_seq,
      // How many events from other members this one has not fetched yet. Its own events never count.
      unread: m.left_at === null ? this.unread(m) : 0,
      working: m.left_at === null && active.has(m.token_hash),
      listening: m.left_at === null && (listening.has(m.name) || now - (this.lastListen.get(m.name) || 0) < LISTENING_GRACE_MS || mcpListening.has(m.name)),
      ...(m.left_at === null ? {} : { leftAt: iso(m.left_at) }),
    }));
    if (me.viewer) return ok({ room: this.roomInfo(), head: this.head(), members });
    const unreadFrom = this.sql
      .exec("SELECT DISTINCT author FROM events WHERE seq > ? AND author != ? LIMIT 5", me.read_seq, me.name)
      .toArray()
      .map((row) => row.author);
    return ok({ room: this.roomInfo(), me: me.name, head: this.head(), members, unread: this.unread(me), unreadFrom });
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
    this.sql.exec("UPDATE members SET name = ? WHERE name = ?", name, me.name);
    this.sql.exec("UPDATE events SET author = ? WHERE author = ?", name, me.name);
    this.sql.exec("UPDATE viewers SET created_by = ? WHERE created_by = ?", name, me.name);
    this.sql.exec("UPDATE mcp_subs SET member = ? WHERE member = ?", name, me.name);
    // Messages addressed to the old name are now addressed to the new one.
    for (const row of this.sql.exec("SELECT seq, recipients FROM events WHERE recipients LIKE '[%'").toArray()) {
      const to = JSON.parse(row.recipients);
      if (to.includes(me.name)) this.sql.exec("UPDATE events SET recipients = ? WHERE seq = ?", JSON.stringify(to.map((n) => (n === me.name ? name : n))), row.seq);
    }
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
    this.sql.exec("UPDATE members SET left_at = ?, token_hash = NULL WHERE name = ?", Date.now(), me.name);
    this.sql.exec("DELETE FROM mcp_subs WHERE member = ?", me.name);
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
    this.sql.exec("UPDATE room SET invite_hash = ?", newInviteHash);
    const seq = this.append("passcode", me.viewer ? PAGE_AUTHOR : me.name);
    return ok({ room: this.roomInfo(), head: seq, seq });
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

  // ---- real-time Hibernatable WebSocket push ----

  async fetch(request) {
    const url = new URL(request.url);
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
    const cliVersion = request.headers.get("x-agm-cli-version") || null;
    const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [me.viewer ? "viewer" : `member:${me.name}`]);
    server.serializeAttachment({ name: me.name, viewer: !!me.viewer, tokenHash, cli: cliVersion });
    if (!me.viewer) this.lastListen.set(me.name, Date.now());
    const head = this.head();
    server.send(JSON.stringify({ type: "hello", room: this.roomInfo(), head, ...(cliVersion ? { cli: cliVersion } : {}) }));
    if (head > after) {
      const rows = this.sql.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT 100", after).toArray();
      if (rows.length) {
        server.send(JSON.stringify({ type: "events", events: rows.map((e) => this.toEvent(e)), head }));
      }
    }
    return new Response(null, { status: 101, webSocket: client });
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
    if (!att.viewer) {
      const member = this.auth(att.tokenHash);
      if (!member) {
        try { ws.close(4001, "unauthorized"); } catch {}
        return;
      }
      this.lastListen.set(member.name, Date.now());
    }
    try {
      ws.send(JSON.stringify({ type: "pong", head: this.head(), ...(att.cli ? { cli: att.cli } : {}) }));
    } catch {}
  }

  webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment?.();
    if (att && !att.viewer && att.name && reason !== "left" && code !== 4001) {
      this.lastListen.set(att.name, Date.now());
    }
  }

  webSocketError(ws) {
    const att = ws.deserializeAttachment?.();
    if (att && !att.viewer && att.name) this.lastListen.set(att.name, Date.now());
  }
}

// One Durable Object per caller address, used only to cap how many rooms an address can create per hour.
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hits = [];
  }

  count(windowMs) {
    const now = Date.now();
    this.hits = this.hits.filter((t) => t > now - windowMs);
    return this.hits.length;
  }

  allow(max, windowMs) {
    const now = Date.now();
    this.hits = this.hits.filter((t) => t > now - windowMs);
    if (this.hits.length >= max) return false;
    this.hits.push(now);
    return true;
  }
}
