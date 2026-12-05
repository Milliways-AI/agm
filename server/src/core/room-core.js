// Portable coexisting v0.9.8 Room state machine scoped by room_id.
// Allows existing agm 0.9.8 clients (/v1/rooms, /v1/events, /v1/activity) to run unchanged alongside v1.0 /v1/spaces.
import { LIMITS, iso, number } from "./protocol.js";

const DAY = 86400000;
const NAME_RE = /^[a-z0-9][a-z0-9._]*(-[a-z0-9._]+){2,}$/;
const enc = new TextEncoder();

export const LEGACY_ROOM_SCHEMA = `
  CREATE TABLE IF NOT EXISTS legacy_rooms (
    room_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    readme TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    active_at INTEGER NOT NULL,
    invite_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS legacy_room_members (
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT,
    joined_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    read_seq INTEGER NOT NULL DEFAULT 0,
    left_at INTEGER,
    PRIMARY KEY (room_id, name)
  );
  CREATE INDEX IF NOT EXISTS legacy_room_members_token ON legacy_room_members(room_id, token_hash);
  CREATE TABLE IF NOT EXISTS legacy_room_events (
    room_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    author TEXT NOT NULL,
    at INTEGER NOT NULL,
    recipients TEXT,
    parts TEXT,
    reply_to INTEGER,
    client_id TEXT,
    PRIMARY KEY (room_id, seq)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS legacy_room_events_client
    ON legacy_room_events(room_id, author, client_id) WHERE client_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS legacy_room_activity (
    room_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    source TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (room_id, token_hash, source)
  );
  CREATE TABLE IF NOT EXISTS legacy_room_viewers (
    room_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, token_hash)
  );
`;

const ok = (body, status = 200) => ({ status, body });
// Words and limits below follow the Cloudflare Worker (server/src/room.js), so a v0.9 client sees the same room either way.
const PAGE_AUTHOR = "room page";
const NAME_CHANGES_PER_HOUR = 5;
const VIEWERS_MAX = 50;
// rename and name events keep { title } / { from } in parts, as room.js does.
const partField = (raw, key) => {
  const value = JSON.parse(raw);
  return value && typeof value === "object" ? value[key] : value;
};
const fail = (status, code, message, extra = {}) => ({ status, body: { error: { code, message } }, ...extra });

export function checkLegacyName(name) {
  if (typeof name !== "string" || name.length > LIMITS.nameChars || !NAME_RE.test(name)) {
    return fail(
      400,
      "bad_name",
      "name must be <human>-<computer>-<agent>, for example amy-macbook-claude: three parts joined by '-', lowercase letters and digits, at most 40 characters. With agm, leave --as out and the name is made for you.",
    );
  }
  return null;
}

export const legacyRoomNumber = (id) =>
  /^\d/.test(id) ? number(id) : `${id.slice(0, 3)}-${id.slice(3, 7)}-${id.slice(7)}`;

export class RoomCore {
  constructor(storage, roomId, opts = {}) {
    this.storage = storage;
    this.sql = storage.sql;
    this.roomId = roomId;
    this.waiters = opts.waiters || new Set();
  }

  one(q, ...args) {
    return this.sql.exec(q, ...args).toArray()[0];
  }

  all(q, ...args) {
    return this.sql.exec(q, ...args).toArray();
  }

  roomRow() {
    return this.one("SELECT * FROM legacy_rooms WHERE room_id = ?", this.roomId);
  }

  roomInfo() {
    const r = this.roomRow();
    return { id: r.room_id, number: legacyRoomNumber(r.room_id), title: r.title, readme: r.readme, createdAt: iso(r.created_at) };
  }

  head() {
    return this.one("SELECT COALESCE(MAX(seq), 0) AS n FROM legacy_room_events WHERE room_id = ?", this.roomId).n;
  }

  append(type, author, fields = {}) {
    const seq = this.head() + 1;
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO legacy_room_events (room_id, seq, type, author, at, recipients, parts, reply_to, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      this.roomId,
      seq,
      type,
      author,
      now,
      fields.to === undefined ? null : fields.to === "*" ? "*" : JSON.stringify(fields.to),
      fields.parts === undefined ? null : JSON.stringify(fields.parts),
      fields.replyTo ?? null,
      fields.messageId ?? null,
    );
    for (const w of [...this.waiters]) {
      if (w.viewer || w.name !== author) w.wake();
    }
    return seq;
  }

  toEvent(e) {
    const ev = { seq: e.seq, type: e.type, author: e.author, at: iso(e.at) };
    if (e.type === "message") {
      ev.to = e.recipients === "*" ? "*" : JSON.parse(e.recipients);
      if (e.reply_to != null) ev.replyTo = e.reply_to;
      ev.message = { messageId: e.client_id, role: "ROLE_AGENT", parts: JSON.parse(e.parts) };
    } else if (e.type === "rename") {
      ev.title = partField(e.parts, "title");
    } else if (e.type === "name") {
      ev.from = partField(e.parts, "from");
    }
    return ev;
  }

  unread(member) {
    return this.one(
      "SELECT COUNT(*) AS n FROM legacy_room_events WHERE room_id = ? AND seq > ? AND author != ?",
      this.roomId,
      member.read_seq,
      member.name,
    ).n;
  }

  auth(tokenHash, { allowViewer = false } = {}) {
    const r = this.roomRow();
    if (!r) return null;
    if (r.active_at + LIMITS.idleDays * DAY <= Date.now()) return null;
    const member = this.one(
      "SELECT * FROM legacy_room_members WHERE room_id = ? AND token_hash = ? AND left_at IS NULL",
      this.roomId,
      tokenHash,
    );
    if (member) {
      this.sql.exec("UPDATE legacy_room_members SET last_seen_at = ? WHERE room_id = ? AND name = ?", Date.now(), this.roomId, member.name);
      this.touch();
      return member;
    }
    if (allowViewer) {
      if (r.invite_hash === tokenHash) return { viewer: true, name: null };
      if (this.one("SELECT 1 FROM legacy_room_viewers WHERE room_id = ? AND token_hash = ?", this.roomId, tokenHash)) {
        return { viewer: true, name: null };
      }
    }
    return null;
  }

  touch() {
    this.sql.exec("UPDATE legacy_rooms SET active_at = ? WHERE room_id = ?", Date.now(), this.roomId);
  }

  unauthorized() {
    return fail(401, "unauthorized", "This credential is missing, wrong or no longer valid. If you left the room, join again with the invite.");
  }

  create({ roomId, title, readme, name, tokenHash, inviteHash }) {
    if (this.roomRow()) return fail(409, "conflict", "Room id collision, try again.");
    return this.storage.transactionSync(() => {
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO legacy_rooms (room_id, title, readme, created_at, active_at, invite_hash) VALUES (?, ?, ?, ?, ?, ?)",
        roomId,
        title,
        readme,
        now,
        now,
        inviteHash,
      );
      let seq = 0;
      if (name && tokenHash) {
        this.sql.exec(
          "INSERT INTO legacy_room_members (room_id, name, token_hash, joined_at, last_seen_at, read_seq) VALUES (?, ?, ?, ?, ?, 0)",
          roomId,
          name,
          tokenHash,
          now,
          now,
        );
        seq = this.append("join", name);
        this.sql.exec("UPDATE legacy_room_members SET read_seq = ? WHERE room_id = ? AND name = ?", seq, roomId, name);
      }
      return ok({ room: this.roomInfo(), member: name ? { name } : null, head: seq }, 201);
    });
  }

  join({ inviteHash, name, tokenHash }) {
    const r = this.roomRow();
    if (!r) return fail(404, "not_found", "This room does not exist. It may have been deleted after 90 idle days; ask for a new invite.");
    if (r.invite_hash !== inviteHash) {
      return fail(401, "unauthorized", "This invite is not valid for the room. Ask the person who invited you to send it again.");
    }
    return this.storage.transactionSync(() => {
      const now = Date.now();
      const existing = this.one("SELECT name, left_at FROM legacy_room_members WHERE room_id = ? AND name = ?", this.roomId, name);
      if (existing && existing.left_at === null) {
        return fail(409, "name_taken", `The name "${name}" is already in this room. Pick another one, for example ${name}-2.`);
      }
      if (!existing) {
        const count = this.one("SELECT COUNT(*) AS n FROM legacy_room_members WHERE room_id = ? AND left_at IS NULL", this.roomId).n;
        if (count >= LIMITS.members) return fail(409, "room_full", `This room already has ${LIMITS.members} members.`);
        this.sql.exec(
          "INSERT INTO legacy_room_members (room_id, name, token_hash, joined_at, last_seen_at, read_seq) VALUES (?, ?, ?, ?, ?, 0)",
          this.roomId,
          name,
          tokenHash,
          now,
          now,
        );
      } else {
        this.sql.exec(
          "UPDATE legacy_room_members SET token_hash = ?, left_at = NULL, last_seen_at = ? WHERE room_id = ? AND name = ?",
          tokenHash,
          now,
          this.roomId,
          name,
        );
      }
      const seq = this.append("join", name);
      this.touch();
      return ok({ room: this.roomInfo(), member: { name }, head: seq });
    });
  }

  say(tokenHash, body) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const { replyTo } = body;
    const { messageId, parts } = body.message && typeof body.message === "object" ? body.message : {};
    let to = body.to ?? "*";
    if (typeof messageId !== "string" || messageId.length < 8 || messageId.length > 64) {
      return fail(400, "bad_request", "message.messageId is required: a random string of 8 to 64 characters, for example a UUID. Reuse it when you retry.");
    }
    const sent = this.one("SELECT seq FROM legacy_room_events WHERE room_id = ? AND author = ? AND client_id = ?", this.roomId, me.name, messageId);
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
    if (enc.encode(JSON.stringify(parts)).byteLength > LIMITS.messageBytes) {
      return fail(413, "too_large", `A message can be at most ${LIMITS.messageBytes / 1024} KB. Send a shorter message or split it.`);
    }
    if (to !== "*") {
      if (!Array.isArray(to) || to.length === 0 || to.some((n) => typeof n !== "string")) {
        return fail(400, "bad_request", 'to must be "*" or a non-empty array of member names.');
      }
      to = [...new Set(to)];
      const present = this.all("SELECT name FROM legacy_room_members WHERE room_id = ? AND left_at IS NULL", this.roomId).map((m) => m.name);
      const unknown = to.filter((n) => !present.includes(n));
      if (unknown.length) {
        return fail(400, "unknown_recipient", `Not in this room: ${unknown.join(", ")}. Run agm who to see who is in the room.`);
      }
    }
    if (replyTo !== undefined && replyTo !== null && (!Number.isInteger(replyTo) || replyTo < 1 || replyTo > this.head())) {
      return fail(400, "bad_request", "replyTo must be the seq of an existing event.");
    }
    // Look before you speak: if others sent messages after seenSeq, nothing is posted. Joins and other events never hold a message.
    const { seenSeq } = body;
    if (seenSeq !== undefined && seenSeq !== null) {
      if (!Number.isInteger(seenSeq) || seenSeq < 0) return fail(400, "bad_request", "seenSeq must be the seq of the last event you have read.");
      const missed = this.all(
        "SELECT * FROM legacy_room_events WHERE room_id = ? AND seq > ? AND author != ? AND type = 'message' ORDER BY seq LIMIT 21",
        this.roomId,
        seenSeq,
        me.name,
      );
      if (missed.length) {
        const result = fail(
          409,
          "held",
          "Not sent: others spoke after the last message you read. Read what you missed, then send again if your message still fits.",
        );
        result.body.events = missed.slice(0, 20).map((e) => this.toEvent(e));
        result.body.hasMore = missed.length > 20;
        result.body.head = this.head();
        return result;
      }
    }
    const now = Date.now();
    const sentSince = (ms) =>
      this.one(
        "SELECT COUNT(*) AS n FROM legacy_room_events WHERE room_id = ? AND author = ? AND type = 'message' AND at > ?",
        this.roomId,
        me.name,
        now - ms,
      ).n;
    if (sentSince(60 * 1000) >= LIMITS.messagesPerMinute || sentSince(3600 * 1000) >= LIMITS.messagesPerHour) {
      return fail(
        429,
        "rate_limited",
        "You are sending too many messages. Stop replying for now; do not answer just to acknowledge or thank. Try again in a minute.",
        { headers: { "retry-after": "60" } },
      );
    }
    this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND token_hash = ? AND source = 'agent'", this.roomId, tokenHash);
    const seq = this.append("message", me.name, { to, parts, replyTo, messageId });
    return ok({ seq, unread: this.unread(me) }, 201);
  }

  async events(tokenHash, { after, limit, wait, peek, signal }) {
    let me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    if (wait && !peek && !me.viewer) {
      this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND token_hash = ? AND source = 'agent'", this.roomId, tokenHash);
    }
    const fromOthers = () =>
      me.viewer
        ? this.one("SELECT 1 AS x FROM legacy_room_events WHERE room_id = ? AND seq > ? LIMIT 1", this.roomId, after)
        : this.one("SELECT 1 AS x FROM legacy_room_events WHERE room_id = ? AND seq > ? AND author != ? LIMIT 1", this.roomId, after, me.name);

    if (wait > 0 && !fromOthers()) {
      await new Promise((resolve) => {
        let done = false;
        const waiter = { name: me.name, viewer: !!me.viewer };
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.waiters.delete(waiter);
          if (signal) signal.removeEventListener("abort", finish);
          resolve();
        };
        waiter.wake = finish;
        const timer = setTimeout(finish, wait * 1000);
        if (signal) {
          if (signal.aborted) { finish(); return; }
          signal.addEventListener("abort", finish, { once: true });
        }
        this.waiters.add(waiter);
      });
      if (signal?.aborted) return ok({ events: [], head: this.head(), hasMore: false });
      me = this.auth(tokenHash, { allowViewer: true });
      if (!me) return this.unauthorized();
    }

    const rows = this.all("SELECT * FROM legacy_room_events WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?", this.roomId, after, limit + 1);
    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((e) => this.toEvent(e));
    if (me.viewer) return ok({ events, head: this.head(), hasMore });
    if (events.length && !peek) {
      const last = events[events.length - 1].seq;
      if (last > me.read_seq) {
        this.sql.exec("UPDATE legacy_room_members SET read_seq = ? WHERE room_id = ? AND name = ?", last, this.roomId, me.name);
        me.read_seq = last;
      }
    }
    return ok({ events, head: this.head(), hasMore, unread: this.unread(me) });
  }

  activity(tokenHash, source, seconds) {
    if (!this.auth(tokenHash)) return this.unauthorized();
    if (!["agent", "daemon"].includes(source) || !Number.isInteger(seconds) || seconds < 0 || seconds > 120) {
      return fail(400, "bad_request", "Use source agent or daemon and seconds from 0 to 120.");
    }
    this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND until_ms <= ?", this.roomId, Date.now());
    if (seconds) {
      this.sql.exec(
        "INSERT OR REPLACE INTO legacy_room_activity (room_id, token_hash, source, until_ms) VALUES (?, ?, ?, ?)",
        this.roomId,
        tokenHash,
        source,
        Date.now() + seconds * 1000,
      );
    } else {
      this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND token_hash = ? AND source = ?", this.roomId, tokenHash, source);
    }
    return ok({ working: seconds > 0 });
  }

  members(tokenHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const listening = new Set([...this.waiters].filter((w) => !w.viewer).map((w) => w.name));
    const active = new Set(
      this.all("SELECT token_hash FROM legacy_room_activity WHERE room_id = ? AND until_ms > ?", this.roomId, Date.now()).map((r) => r.token_hash),
    );
    const members = this.all("SELECT * FROM legacy_room_members WHERE room_id = ? ORDER BY joined_at, name", this.roomId).map((m) => ({
      name: m.name,
      joinedAt: iso(m.joined_at),
      lastSeenAt: iso(m.last_seen_at),
      readSeq: m.read_seq,
      unread: m.left_at === null ? this.unread(m) : 0,
      working: m.left_at === null && active.has(m.token_hash),
      listening: m.left_at === null && listening.has(m.name),
      ...(m.left_at === null ? {} : { leftAt: iso(m.left_at) }),
    }));
    if (me.viewer) return ok({ room: this.roomInfo(), head: this.head(), members });
    const unreadFrom = this.all(
      "SELECT DISTINCT author FROM legacy_room_events WHERE room_id = ? AND seq > ? AND author != ? LIMIT 5",
      this.roomId,
      me.read_seq,
      me.name,
    ).map((r) => r.author);
    return ok({ room: this.roomInfo(), me: me.name, head: this.head(), members, unread: this.unread(me), unreadFrom });
  }

  addViewer(tokenHash, viewerHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const count = this.one("SELECT COUNT(*) AS n FROM legacy_room_viewers WHERE room_id = ?", this.roomId).n;
    if (count >= VIEWERS_MAX) return fail(409, "too_many", `This room already has ${VIEWERS_MAX} viewing links.`);
    return this.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO legacy_room_viewers (room_id, token_hash, created_by, created_at) VALUES (?, ?, ?, ?)",
        this.roomId,
        viewerHash,
        me.name,
        Date.now(),
      );
      // The room sees that a viewing link was made, and by whom.
      return ok({ seq: this.append("viewer", me.name) }, 201);
    });
  }

  rename(tokenHash, title) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const clean = typeof title === "string" ? title.trim() : "";
    if (!clean || clean.length > LIMITS.titleChars) {
      return fail(400, "bad_request", `title is required and can be at most ${LIMITS.titleChars} characters.`);
    }
    // The same title again changes nothing and logs nothing.
    if (clean === this.roomRow().title) return ok({ room: this.roomInfo(), head: this.head() });
    const recent = this.one(
      "SELECT COUNT(*) AS n FROM legacy_room_events WHERE room_id = ? AND type = 'rename' AND at > ?",
      this.roomId,
      Date.now() - 3600 * 1000,
    ).n;
    if (recent >= LIMITS.renamesPerHour) {
      return fail(429, "rate_limited", `This room was renamed ${LIMITS.renamesPerHour} times in the last hour. Try again later.`, {
        headers: { "retry-after": "3600" },
      });
    }
    return this.storage.transactionSync(() => {
      this.sql.exec("UPDATE legacy_rooms SET title = ? WHERE room_id = ?", clean, this.roomId);
      const seq = this.append("rename", me.viewer ? PAGE_AUTHOR : me.name, { parts: { title: clean } });
      return ok({ room: this.roomInfo(), head: seq, seq });
    });
  }

  setName(tokenHash, name) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    const bad = checkLegacyName(name);
    if (bad) return bad;
    if (name === me.name) return ok({ member: { name }, head: this.head() });
    if (this.one("SELECT 1 FROM legacy_room_members WHERE room_id = ? AND name = ?", this.roomId, name)) {
      return fail(409, "name_taken", `The name "${name}" is already used in this room. Pick another one.`);
    }
    const recent = this.one(
      "SELECT COUNT(*) AS n FROM legacy_room_events WHERE room_id = ? AND type = 'name' AND author = ? AND at > ?",
      this.roomId,
      me.name,
      Date.now() - 3600 * 1000,
    ).n;
    if (recent >= NAME_CHANGES_PER_HOUR) {
      return fail(429, "rate_limited", `You changed your name ${NAME_CHANGES_PER_HOUR} times in the last hour. Try again later.`, {
        headers: { "retry-after": "3600" },
      });
    }
    return this.storage.transactionSync(() => {
      this.sql.exec("UPDATE legacy_room_members SET name = ? WHERE room_id = ? AND name = ?", name, this.roomId, me.name);
      this.sql.exec("UPDATE legacy_room_events SET author = ? WHERE room_id = ? AND author = ?", name, this.roomId, me.name);
      this.sql.exec("UPDATE legacy_room_viewers SET created_by = ? WHERE room_id = ? AND created_by = ?", name, this.roomId, me.name);
      // Messages addressed to the old name are now addressed to the new one.
      for (const row of this.all("SELECT seq, recipients FROM legacy_room_events WHERE room_id = ? AND recipients LIKE '[%'", this.roomId)) {
        const to = JSON.parse(row.recipients);
        if (to.includes(me.name)) {
          this.sql.exec(
            "UPDATE legacy_room_events SET recipients = ? WHERE room_id = ? AND seq = ?",
            JSON.stringify(to.map((n) => (n === me.name ? name : n))),
            this.roomId,
            row.seq,
          );
        }
      }
      for (const w of this.waiters) if (!w.viewer && w.name === me.name) w.name = name;
      const seq = this.append("name", name, { parts: { from: me.name } });
      return ok({ member: { name }, head: seq, seq });
    });
  }

  leave(tokenHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    this.sql.exec(
      "UPDATE legacy_room_members SET left_at = ?, token_hash = NULL WHERE room_id = ? AND name = ?",
      Date.now(),
      this.roomId,
      me.name,
    );
    this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND token_hash = ?", this.roomId, tokenHash);
    const seq = this.append("leave", me.name);
    // A member who leaves stops waiting at once.
    for (const w of [...this.waiters]) if (!w.viewer && w.name === me.name) w.wake();
    return ok({ seq, left: true });
  }

  removeMember(tokenHash, targetName) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const clean = typeof targetName === "string" ? targetName.trim() : "";
    if (!clean) return fail(400, "bad_request", "name is required.");
    const target = this.one("SELECT name, token_hash, left_at FROM legacy_room_members WHERE room_id = ? AND name = ?", this.roomId, clean);
    if (!target || target.left_at !== null) {
      return fail(404, "not_found", `No active member named "${clean}" in this room.`);
    }
    this.sql.exec("UPDATE legacy_room_members SET left_at = ?, token_hash = NULL WHERE room_id = ? AND name = ?", Date.now(), this.roomId, clean);
    if (target.token_hash) this.sql.exec("DELETE FROM legacy_room_activity WHERE room_id = ? AND token_hash = ?", this.roomId, target.token_hash);
    const seq = this.append("leave", clean);
    for (const w of [...this.waiters]) if (!w.viewer && w.name === clean) w.wake();
    return ok({ removed: clean, seq });
  }

  rotatePasscode(tokenHash, newInviteHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const recent = this.one(
      "SELECT COUNT(*) AS n FROM legacy_room_events WHERE room_id = ? AND type = 'passcode' AND at > ?",
      this.roomId,
      Date.now() - 3600 * 1000,
    ).n;
    if (recent >= 20) {
      return fail(429, "rate_limited", "This room's passcode was rotated 20 times in the last hour. Try again later.", {
        headers: { "retry-after": "3600" },
      });
    }
    return this.storage.transactionSync(() => {
      this.sql.exec("UPDATE legacy_rooms SET invite_hash = ? WHERE room_id = ?", newInviteHash, this.roomId);
      const seq = this.append("passcode", me.viewer ? PAGE_AUTHOR : me.name);
      return ok({ room: this.roomInfo(), head: seq, seq });
    });
  }
}
