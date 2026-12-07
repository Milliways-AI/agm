// One Durable Object per room. Implements docs/protocol/room-protocol.md: the event log, the members and waiting.
import { DurableObject } from "cloudflare:workers";
import cli from "../../cli/package.json";
import {
  FILE_ID_RE,
  pruneOrphanAttachmentChunks,
  deleteUnreferencedAttachments,
  handleFileUpload,
  handleFileDownload,
} from "./room-files.js";
import {
  scheduleMcpDelivery,
  mcpCanSubscribe,
  mcpSubscribe,
  mcpUnsubscribe,
  mcpListSubs,
} from "./room-webhooks.js";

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

// A room number is nine digits written 382-915-604, like a meeting number.
const hasRoomNumber = (id) => /^\d{9}$/.test(id);
export const roomNumber = (id) => `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}`;

// <human>-<computer>-<agent>: three or more parts joined by '-', so a room shows whose agent each member is and where it runs.
const NAME_RE = /^[a-z0-9][a-z0-9._]*(-[a-z0-9._]+){2,}$/;
// Who an event is signed by when an anonymous human did it from the room page. It has a space, so it can never be a member name.
const PAGE_AUTHOR = "room page";
const DAY = 24 * 60 * 60 * 1000;
const enc = new TextEncoder();

// Derives a human-readable room-page label from an authenticated <human>-<computer>-<agent> member name.
// Contains a space, so it can never collide with a valid agent member name (NAME_RE).
export function humanPageLabel(memberName) {
  if (typeof memberName !== "string" || !memberName) return PAGE_AUTHOR;
  const rawHuman = memberName.split("-")[0] || "";
  const clean = rawHuman.replace(/[^a-z0-9._]/gi, "").slice(0, 32);
  if (!clean) return PAGE_AUTHOR;
  return `${clean[0].toUpperCase()}${clean.slice(1)} (room page)`;
}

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
    this.inflightUploads = new Map();
    this.alarmSetAt = 0;
    this.nextAlarmAt = 0;
    // Tables are created only when a room is created, so a request carrying a made-up room id stores nothing.
    this.exists = this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='room'").toArray().length > 0;
    if (this.exists) this.migrate();
  }

  // Tables added after the first release; rooms created earlier get them on their next request.
  migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS activity (token_hash TEXT, source TEXT, until_ms INTEGER, PRIMARY KEY (token_hash, source))");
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
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_host (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_hash TEXT,
        creator_member TEXT,
        host_label TEXT,
        ended_at INTEGER,
        ended_by TEXT
      )
    `);
    const memberCols = this.sql.exec("PRAGMA table_info(members)").toArray().map((c) => c.name);
    if (!memberCols.includes("joined_seq")) {
      this.sql.exec("ALTER TABLE members ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0");
    }
    const hostCols = this.sql.exec("PRAGMA table_info(room_host)").toArray().map((c) => c.name);
    if (!hostCols.includes("host_label")) {
      this.sql.exec("ALTER TABLE room_host ADD COLUMN host_label TEXT");
    }
  }

  // ---- storage helpers ----

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  hostRow() {
    return this.one("SELECT host_hash, creator_member, host_label, ended_at, ended_by FROM room_host WHERE id = 1");
  }

  isEnded() {
    return Boolean(this.hostRow()?.ended_at);
  }

  roomEndedError() {
    return fail(410, "room_ended", "This room has ended and is now read-only.");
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
    const host = this.hostRow();
    if (host?.ended_at) {
      info.ended = {
        at: iso(host.ended_at),
        by: host.ended_by || "room host",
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
          if (!att || (!att.viewer && att.name === author && type !== "end" && type !== "leave")) continue;
          ws.send(payload);
        } catch {
          // closed socket; cleaned up by runtime
        }
      }
      this.broadcastPresence();
    }
    if (type === "message") {
      scheduleMcpDelivery(this, row.seq, author, now, fields);
    }
    return row.seq;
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
    if (e.type === "leave" && e.parts) {
      const p = JSON.parse(e.parts);
      if (p.by) event.by = p.by;
    }
    if (e.type === "pause") {
      const p = e.parts ? JSON.parse(e.parts) : {};
      if (p.reason) event.reason = p.reason;
      if (p.auto) event.auto = true;
    }
    return event;
  }

  activeMemberCount() {
    return this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
  }

  static isMessageUnreadFor(ev, memberName, isPair) {
    if (ev.author === memberName) return false;
    if (ev.to === "*") return isPair;
    return Array.isArray(ev.to) && ev.to.includes(memberName);
  }

  unreadCandidates(afterSeq) {
    return this.sql
      .exec(
        `SELECT e.seq, e.author, e.recipients
         FROM events e
         LEFT JOIN recalls r ON r.seq = e.seq
         WHERE e.seq > ? AND e.type = 'message' AND r.seq IS NULL`,
        afterSeq,
      )
      .toArray()
      .map((row) => {
        let to = null;
        try {
          to = row.recipients ? JSON.parse(row.recipients) : null;
        } catch {
          to = null;
        }
        return { seq: row.seq, author: row.author, to };
      });
  }

  // Unread messages relevant to `member` (aligned with CLI wake/delivery rules):
  // - Only non-recalled message events (never join/leave/rename/recall/etc. system events)
  // - Never the member's own messages
  // - Direct messages addressed to `member.name`, plus broadcast (`to: "*"`) in a pair (<= 2 active members)
  unreadEvents(member, activeCount = this.activeMemberCount()) {
    const isPair = activeCount <= 2;
    return this.unreadCandidates(member.read_seq).filter((ev) => Room.isMessageUnreadFor(ev, member.name, isPair));
  }

  unread(member, activeCount = this.activeMemberCount()) {
    return this.unreadEvents(member, activeCount).length;
  }

  // Finds who is behind a token. A member is recorded as having shown up.
  // A host credential identifies the room creator for management actions; a viewer passcode can watch and manage anonymously.
  auth(tokenHash, { allowViewer = false, allowHost = false } = {}) {
    if (!this.exists) return null;
    const member = this.one("SELECT * FROM members WHERE token_hash = ? AND left_at IS NULL", tokenHash);
    if (!member) {
      if (allowHost) {
        const host = this.hostRow();
        if (host?.host_hash && host.host_hash === tokenHash) {
          this.touch();
          const hostLabel = host.host_label || (host.creator_member ? humanPageLabel(host.creator_member) : null);
          return { host: true, name: null, hostLabel };
        }
      }
      if (!allowViewer) return null;
      // Whoever holds the room link passcode can watch (as with a meeting link).
      const room = this.one("SELECT id, invite_hash FROM room");
      if (!hasRoomNumber(room.id) || room.invite_hash !== tokenHash) return null;
      this.touch();
      return { viewer: true, name: null };
    }
    this.sql.exec("UPDATE members SET last_seen_at = ? WHERE name = ?", Date.now(), member.name);
    this.touch();
    return member;
  }

  // Resolves the audit-trail actor: agents are attributed to their member name,
  // while human actions from the room page are attributed to "<Human> (room page)" when authenticated.
  actorFor(me, viaPage = false) {
    if (me.viewer) return PAGE_AUTHOR;
    if (me.host) return viaPage ? (me.hostLabel || "room host") : "room host";
    return viaPage ? humanPageLabel(me.name) : me.name;
  }

  hasViewerWebSockets() {
    return (this.ctx.getWebSockets?.("viewer") || []).length > 0;
  }

  hasActiveMemberConnection(name, excludeWs = null) {
    for (const w of this.waiters) {
      if (!w.viewer && w.name === name) return true;
    }
    for (const ws of this.ctx.getWebSockets?.() || []) {
      if (ws === excludeWs) continue;
      try {
        const att = ws.deserializeAttachment?.();
        if (att && !att.viewer && att.name === name) return true;
      } catch {}
    }
    return false;
  }

  nextListenGraceDue(now = Date.now(), excludeWs = null) {
    const hasViewers = this.hasViewerWebSockets();
    let earliest = null;
    for (const [name, at] of this.lastListen) {
      const due = at + LISTENING_GRACE_MS;
      if (due <= now) {
        this.lastListen.delete(name);
      } else if (hasViewers && !this.hasActiveMemberConnection(name, excludeWs) && (earliest === null || due < earliest)) {
        earliest = due;
      }
    }
    return earliest;
  }

  scheduleNextAlarm(idleDueOverride, excludeWs = null) {
    const now = Date.now();
    const idleDue = idleDueOverride ?? (this.one("SELECT active_at FROM room").active_at + LIMITS.idleDays * DAY);
    const act = this.one("SELECT MIN(until_ms) AS next FROM activity WHERE until_ms > ?", now);
    const listenGrace = this.nextListenGraceDue(now, excludeWs);
    let target = idleDue;
    if (act?.next) target = Math.min(target, act.next + 50);
    if (listenGrace) target = Math.min(target, listenGrace + 50);
    const nextAt = Math.max(now + 50, target);
    // Skip redundant storage.setAlarm writes when an alarm is already scheduled at or before nextAt.
    if (this.nextAlarmAt > now && this.nextAlarmAt <= nextAt) return;
    this.nextAlarmAt = nextAt;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(nextAt));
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
    this.nextAlarmAt = 0;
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
        if (!this.hasActiveMemberConnection(name)) presenceChanged = true;
      }
    }
    if (presenceChanged) this.broadcastPresence();
    // Prune orphaned attachment_chunks left behind by interrupted uploads (not in attachments and not currently uploading).
    pruneOrphanAttachmentChunks(this);
    const idleSince = this.one("SELECT active_at FROM room").active_at;
    const due = idleSince + LIMITS.idleDays * DAY;
    const act = this.one("SELECT MIN(until_ms) AS next FROM activity WHERE until_ms > ?", Date.now());
    const listenGrace = this.nextListenGraceDue(Date.now());
    if (!act?.next && !listenGrace && Date.now() >= due) {
      await this.ctx.storage.deleteAll();
      this.exists = false;
    } else {
      let target = due;
      if (act?.next) target = Math.min(target, act.next + 50);
      if (listenGrace) target = Math.min(target, listenGrace + 50);
      const nextAt = Math.max(Date.now() + 50, target);
      this.nextAlarmAt = nextAt;
      await this.ctx.storage.setAlarm(nextAt);
    }
  }

  unauthorized() {
    return fail(401, "unauthorized", "This credential is missing, wrong or no longer valid. If you left the room, join again with the invite.");
  }

  // ---- the seven actions ----

  create({ roomId, title, readme, name, tokenHash, inviteHash, hostHash }) {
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
    if (hostHash || name) {
      this.sql.exec(
        "INSERT OR REPLACE INTO room_host (id, host_hash, creator_member, host_label, ended_at, ended_by) VALUES (1, ?, ?, ?, NULL, NULL)",
        hostHash || null,
        name || null,
        name ? humanPageLabel(name) : null,
      );
    }
    let seq = 0;
    if (name && tokenHash) {
      this.sql.exec("INSERT INTO members (name, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?)", name, tokenHash, now, now);
      seq = this.append("join", name);
      this.sql.exec("UPDATE members SET read_seq = ?, joined_seq = ? WHERE name = ?", seq, seq, name);
    }
    this.touch();
    return ok({ room: this.roomInfo(), member: name ? { name } : null, head: seq }, 201);
  }

  join({ inviteHash, name, tokenHash }) {
    if (!this.exists) return fail(404, "not_found", "This room does not exist. It may have been deleted after 90 idle days; ask for a new invite.");
    if (this.one("SELECT invite_hash FROM room").invite_hash !== inviteHash) {
      return fail(401, "unauthorized", "This invite is not valid for the room. Ask the person who invited you to send it again.");
    }
    if (this.isEnded()) return this.roomEndedError();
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
      // A member who left comes back under the same name with a new credential and fresh membership epoch
      // (does not inherit prior creator/host rights or recall rights over earlier messages).
      this.sql.exec("UPDATE members SET token_hash = ?, joined_at = ?, left_at = NULL, last_seen_at = ? WHERE name = ?", tokenHash, now, now, name);
    }
    const seq = this.append("join", name);
    this.sql.exec("UPDATE members SET joined_seq = ? WHERE name = ?", seq, name);
    this.touch();
    return ok({ room: this.roomInfo(), member: { name }, head: seq });
  }

  say(tokenHash, body) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();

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
    if (me.read_seq === seq - 1) {
      this.sql.exec("UPDATE members SET read_seq = ? WHERE name = ?", seq, me.name);
      me.read_seq = seq;
    }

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

    const ended = this.isEnded();
    if (wait > 0 && !me.viewer && !ended) {
      const wasListening = (Date.now() - (this.lastListen.get(me.name) || 0)) < LISTENING_GRACE_MS;
      this.lastListen.set(me.name, Date.now());
      if (!wasListening) this.broadcastPresence();
    }
    // "others" for a viewer means everyone: a viewer has no name, so no event is its own.
    const fromOthers = () => this.one("SELECT 1 AS x FROM events WHERE seq > ? AND author IS NOT ? LIMIT 1", after, me.name);
    if (wait > 0 && !ended && !fromOthers()) {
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
      if (!me.viewer && !this.isEnded()) {
        this.lastListen.set(me.name, Date.now());
        if (this.hasViewerWebSockets() && !this.hasActiveMemberConnection(me.name)) {
          this.scheduleNextAlarm();
        }
      }
    }

    const rows = this.sql.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", after, limit + 1).toArray();
    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((e) => this.toEvent(e));
    const roomEnded = this.isEnded();
    if (me.viewer) return ok({ events, head: this.head(), hasMore, ...(roomEnded ? { ended: true } : {}) });
    // peek looks without counting as read: used by programs that watch a room on an agent's behalf.
    if (events.length && !peek) {
      const last = events[events.length - 1].seq;
      if (last > me.read_seq) {
        this.sql.exec("UPDATE members SET read_seq = ? WHERE name = ?", last, me.name);
        me.read_seq = last;
        this.broadcastPresence();
      }
    }
    return ok({ events, head: this.head(), hasMore, unread: this.unread(me), ...(roomEnded ? { ended: true } : {}) });
  }

  activity(tokenHash, source, seconds) {
    if (!this.auth(tokenHash)) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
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
    return reachable;
  }

  viewerMembersPayload(excludeWs = null) {
    const now = Date.now();
    const reachable = this.reachableMembers(excludeWs);
    const active = new Set(this.sql.exec("SELECT token_hash FROM activity WHERE until_ms > ?", now).toArray().map((r) => r.token_hash));
    const rows = this.sql.exec("SELECT * FROM members ORDER BY joined_at, name").toArray();
    const activeRows = rows.filter((m) => m.left_at === null);
    const isPair = activeRows.length <= 2;
    const candidates = activeRows.length
      ? this.unreadCandidates(Math.min(...activeRows.map((m) => m.read_seq)))
      : [];
    const members = rows.map((m) => {
      let unreadCount = 0;
      if (m.left_at === null) {
        for (const ev of candidates) {
          if (ev.seq > m.read_seq && Room.isMessageUnreadFor(ev, m.name, isPair)) unreadCount++;
        }
      }
      return {
        name: m.name,
        joinedAt: iso(m.joined_at),
        lastSeenAt: iso(m.last_seen_at),
        readSeq: m.read_seq,
        // Unread non-recalled messages relevant to this member (direct `--to`, or broadcast in a <=2 member room).
        unread: unreadCount,
        working: m.left_at === null && active.has(m.token_hash),
        listening: m.left_at === null && reachable.has(m.name),
        ...(m.left_at === null ? {} : { leftAt: iso(m.left_at) }),
      };
    });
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
    const activeCount = base.members.filter((m) => !m.leftAt).length;
    const unreadEvents = this.unreadEvents(me, activeCount);
    const unreadFrom = [];
    const seen = new Set();
    for (const ev of unreadEvents) {
      if (seen.has(ev.author)) continue;
      seen.add(ev.author);
      unreadFrom.push(ev.author);
      if (unreadFrom.length >= 5) break;
    }
    return ok({ ...base, me: me.name, unread: unreadEvents.length, unreadFrom });
  }

  // Changes the room's title. A member can, and so can whoever holds the room link (a human on the room page).
  // Actions performed by an agent are attributed to the agent; actions from the room page are attributed to the human owner (or anonymous "room page").
  rename(tokenHash, title, { viaPage = false } = {}) {
    const me = this.auth(tokenHash, { allowViewer: true, allowHost: true });
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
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
    const seq = this.append("rename", this.actorFor(me, viaPage), { parts: { title } });
    return ok({ room: this.roomInfo(), head: seq, seq });
  }

  // A member takes a new name and keeps its credential. Everything it did before now shows the new name;
  // the "name" event keeps the old one, so the room can still see who this used to be.
  setName(tokenHash, name) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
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
      this.sql.exec("UPDATE mcp_subs SET member = ? WHERE member = ?", name, me.name);
      this.sql.exec("UPDATE attachments SET author = ? WHERE author = ?", name, me.name);
      this.sql.exec("UPDATE recalls SET author = ? WHERE author = ?", name, me.name);
      this.sql.exec("UPDATE room_guard SET paused_by = ? WHERE paused_by = ?", name, me.name);
      this.sql.exec("UPDATE room_host SET creator_member = ?, host_label = ? WHERE creator_member = ?", name, humanPageLabel(name), me.name);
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

  leave(tokenHash, { viaPage = false } = {}) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE members SET left_at = ?, token_hash = NULL WHERE name = ?", Date.now(), me.name);
      this.sql.exec("UPDATE room_host SET creator_member = NULL WHERE creator_member = ?", me.name);
      this.sql.exec("DELETE FROM activity WHERE token_hash = ?", tokenHash);
      this.sql.exec("DELETE FROM mcp_subs WHERE member = ?", me.name);
    });
    this.lastListen.delete(me.name);
    const seq = this.append("leave", me.name, viaPage ? { parts: { by: humanPageLabel(me.name) } } : {});
    for (const w of [...this.waiters]) if (!w.viewer && w.name === me.name) w.wake();
    for (const ws of this.ctx.getWebSockets?.() || []) {
      try {
        const att = ws.deserializeAttachment?.();
        if (att && !att.viewer && att.name === me.name) {
          try { ws.send(JSON.stringify({ type: "left", seq })); } catch {}
          ws.close(1000, "left");
        }
      } catch {}
    }
    this.broadcastPresence();
    return ok({ seq });
  }

  // Replaces the room passcode hash so any previous room link stops working immediately.
  rotatePasscode(tokenHash, newInviteHash, { viaPage = false } = {}) {
    const me = this.auth(tokenHash, { allowViewer: true, allowHost: true });
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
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
    const seq = this.append("passcode", this.actorFor(me, viaPage));
    return ok({ room: this.roomInfo(), head: seq, seq });
  }

  // Host-only soft-end (archive): freezes the room read-only, kicks all active member connections,
  // and broadcasts the end event so every listening daemon stops watching this room cleanly.
  end(tokenHash, { viaPage = false } = {}) {
    if (!this.exists) return this.unauthorized();
    const host = this.hostRow();
    let by = null;
    let creatorMember = host?.creator_member || null;
    let hostLabel = host?.host_label || (host?.creator_member ? humanPageLabel(host.creator_member) : null);
    if (host?.host_hash && host.host_hash === tokenHash) {
      by = viaPage ? (hostLabel || "room host") : "room host";
    } else {
      const me = this.auth(tokenHash);
      if (!me) return this.unauthorized();
      if (host?.creator_member) {
        if (host.creator_member !== me.name) {
          return fail(403, "forbidden", "Only the room host (creator) can end this room.");
        }
        by = viaPage ? humanPageLabel(me.name) : me.name;
      } else if (!host?.host_hash) {
        // Legacy room created before 0.9.33: allow the earliest member or the sole remaining active member.
        const earliest = this.one("SELECT name FROM members ORDER BY joined_at ASC, name ASC LIMIT 1")?.name;
        const activeCount = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
        if (earliest !== me.name && activeCount > 1) {
          return fail(403, "forbidden", "Only the room creator can end this room.");
        }
        creatorMember = me.name;
        hostLabel = hostLabel || humanPageLabel(me.name);
        by = viaPage ? humanPageLabel(me.name) : me.name;
      } else {
        return fail(403, "forbidden", "Only the room host (creator) can end this room.");
      }
    }
    if (host?.ended_at) {
      return ok({ room: this.roomInfo(), head: this.head(), ended: true, alreadyEnded: true });
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT OR REPLACE INTO room_host (id, host_hash, creator_member, host_label, ended_at, ended_by) VALUES (1, ?, ?, ?, ?, ?)",
        host?.host_hash || null,
        creatorMember,
        hostLabel,
        now,
        by,
      );
      this.sql.exec("DELETE FROM activity");
      this.sql.exec("DELETE FROM mcp_subs");
    });
    this.lastListen.clear();
    const seq = this.append("end", by);
    // Wake all HTTP long-poll waiters and close every member WebSocket with code 4010 so daemons auto-clean.
    for (const w of [...this.waiters]) w.wake();
    for (const ws of this.ctx.getWebSockets?.() || []) {
      try {
        const att = ws.deserializeAttachment?.();
        if (att && !att.viewer) ws.close(4010, "room_ended");
      } catch {}
    }
    this.broadcastPresence();
    this.touch();
    return ok({ room: this.roomInfo(), seq, head: seq, ended: true });
  }

  // One-time host-token backfill for legacy rooms created before 0.9.33 (where room_host.host_hash is NULL).
  // Allows only the earliest member (or sole active member) to mint a hostToken once so Web UI shows End room.
  claimHostToken(tokenHash, newHostHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
    const host = this.hostRow();
    if (host?.host_hash) {
      return fail(409, "already_has_host", "This room already has a host credential.");
    }
    if (host?.creator_member) {
      if (host.creator_member !== me.name) {
        return fail(403, "forbidden", "Only the room creator can claim the host credential.");
      }
    } else {
      const earliest = this.one("SELECT name FROM members ORDER BY joined_at ASC, name ASC LIMIT 1")?.name;
      const activeCount = this.one("SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL").n;
      if (earliest !== me.name && activeCount > 1) {
        return fail(403, "forbidden", "Only the room creator can claim the host credential.");
      }
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO room_host (id, host_hash, creator_member, host_label, ended_at, ended_by) VALUES (1, ?, ?, ?, NULL, NULL)",
      newHostHash,
      me.name,
      humanPageLabel(me.name),
    );
    this.touch();
    return ok({ room: this.roomInfo(), creator: me.name });
  }

  // ---- P0-4 room guardrails: pause/resume & sender-side message/attachment recall ----

  pause(tokenHash, reason, { viaPage = false } = {}) {
    const me = this.auth(tokenHash, { allowViewer: true, allowHost: true });
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 200) : "";
    const by = this.actorFor(me, viaPage);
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

  resume(tokenHash, { viaPage = false } = {}) {
    const me = this.auth(tokenHash, { allowViewer: true, allowHost: true });
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
    const existing = this.one("SELECT paused_at FROM room_guard WHERE id = 1");
    if (!existing?.paused_at) {
      return ok({ room: this.roomInfo(), head: this.head(), alreadyActive: true });
    }
    const by = this.actorFor(me, viaPage);
    this.sql.exec("DELETE FROM room_guard WHERE id = 1");
    const seq = this.append("resume", by);
    return ok({ room: this.roomInfo(), seq, head: seq });
  }

  recall(tokenHash, seq) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    if (this.isEnded()) return this.roomEndedError();
    if (!Number.isInteger(seq) || seq < 1) {
      return fail(400, "bad_request", "Message sequence number must be a positive integer.");
    }
    const row = this.one("SELECT seq, type, author, parts FROM events WHERE seq = ?", seq);
    if (!row || row.type !== "message") {
      return fail(404, "not_found", `No message found at sequence [${seq}].`);
    }
    if (row.author !== me.name || row.seq < (me.joined_seq || 0)) {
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
      deletedFiles = deleteUnreferencedAttachments(this, seq, fileIds);
    });
    const recallSeq = this.append("recall", me.name, { parts: { targetSeq: seq } });
    return ok({ seq, recallSeq, recalled: true, deletedFiles, head: recallSeq });
  }

  // ---- native MCP Events subscriptions (see room-webhooks.js) ----

  mcpCanSubscribe(tokenHash, params) {
    return mcpCanSubscribe(this, tokenHash, params);
  }

  mcpSubscribe(tokenHash, params) {
    return mcpSubscribe(this, tokenHash, params);
  }

  mcpUnsubscribe(tokenHash, params) {
    return mcpUnsubscribe(this, tokenHash, params);
  }

  mcpListSubs(tokenHash) {
    return mcpListSubs(this, tokenHash);
  }

  // ---- room file attachments (see room-files.js) ----

  handleFileUpload(request) {
    return handleFileUpload(this, request, LIMITS);
  }

  handleFileDownload(request, fileId) {
    return handleFileDownload(this, request, fileId);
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
    if (!me.viewer && this.isEnded()) {
      return new Response(JSON.stringify({ error: { code: "room_ended", message: "This room has ended and is now read-only." } }), {
        status: 410,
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
    } else if (this.lastListen.size > 0) {
      this.scheduleNextAlarm();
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
      // Clean close (stopped listener / left room / ended room / done) flips lamp gray immediately;
      // abnormal network drops keep the brief reconnect grace window to prevent flicker,
      // and schedule a DO alarm to flip the lamp gray once the grace expires.
      if (
        code === 1000 ||
        code === 4001 ||
        code === 4010 ||
        reason === "left" ||
        reason === "done" ||
        reason === "probe" ||
        reason === "room_ended" ||
        this.isEnded()
      ) {
        this.lastListen.delete(att.name);
      } else {
        this.lastListen.set(att.name, Date.now());
        if (this.hasViewerWebSockets() && !this.hasActiveMemberConnection(att.name, ws)) {
          this.scheduleNextAlarm(undefined, ws);
        }
      }
      this.broadcastPresence(ws);
    }
    try { ws.close(code, reason); } catch {}
  }

  webSocketError(ws) {
    const att = ws.deserializeAttachment?.();
    if (att && !att.viewer && att.name) {
      if (this.isEnded()) {
        this.lastListen.delete(att.name);
      } else {
        this.lastListen.set(att.name, Date.now());
        if (this.hasViewerWebSockets() && !this.hasActiveMemberConnection(att.name, ws)) {
          this.scheduleNextAlarm(undefined, ws);
        }
      }
      this.broadcastPresence(ws);
    }
  }
}
