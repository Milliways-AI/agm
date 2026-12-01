// One Durable Object per room. Implements docs/protocol-haitao-20261124.md: the event log, the members and waiting.
import { DurableObject } from "cloudflare:workers";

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
  // How long after its last wait a member still counts as reachable (it was woken and is answering).
  listenGraceSeconds: 180,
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

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.waiters = new Set();
    this.listenedMemo = new Map(); // exact, lost when this object sleeps
    this.listenedWritten = new Map(); // when the stored copy was last written
    this.alarmSetAt = 0;
    // Tables are created only when a room is created, so a request carrying a made-up room id stores nothing.
    this.exists = this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='room'").toArray().length > 0;
    if (this.exists) this.migrate();
  }

  // Tables added after the first release; rooms created earlier get them on their next request.
  migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS activity (token_hash TEXT, source TEXT, until_ms INTEGER, PRIMARY KEY (token_hash, source))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS viewers (token_hash TEXT PRIMARY KEY, created_by TEXT, created_at INTEGER)");
    // When each member was last waiting for the room (agm listen, agm wait). Kept so that "not listening"
    // can say since when, also after this object was put to sleep.
    this.sql.exec("CREATE TABLE IF NOT EXISTS listened (name TEXT PRIMARY KEY, at INTEGER)");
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
    const row = this.one(
      "INSERT INTO events (type, author, at, recipients, parts, reply_to, client_id) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      type,
      author,
      now,
      fields.to === undefined ? null : JSON.stringify(fields.to),
      fields.parts === undefined ? null : JSON.stringify(fields.parts),
      fields.replyTo ?? null,
      fields.messageId ?? null,
    );
    // Wake everyone waiting, except the author: your own events never end your own wait.
    for (const w of [...this.waiters]) if (w.viewer || w.name !== author) w.wake();
    return row.seq;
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
    this.sql.exec("INSERT INTO members (name, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?)", name, tokenHash, now, now);
    this.exists = true;
    this.migrate();
    const seq = this.append("join", name);
    this.sql.exec("UPDATE members SET read_seq = ? WHERE name = ?", seq, name);
    this.touch();
    return ok({ room: this.roomInfo(), member: { name }, head: seq }, 201);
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
    // Who this message is meant for, and whether it gets to them: taken before posting, since posting ends
    // the waits. A message to everyone is meant for someone only when there are two in the room.
    const others = this.sql.exec("SELECT * FROM members WHERE left_at IS NULL AND name != ?", me.name).toArray();
    const meant = to === "*" ? (others.length === 1 ? others : []) : others.filter((m) => to.includes(m.name));
    const recipients = this.reach(meant).map((r) => ({ name: r.name, reachable: r.reachable, ...(r.listenedAt ? { listenedAt: iso(r.listenedAt) } : {}) }));
    const seq = this.append("message", me.name, { to, parts, replyTo, messageId });
    // others: how many other members are in the room, so the sender can tell a message to everyone in a
    // larger room is meant for nobody in particular.
    return ok({ seq, unread: this.unread(me), recipients, others: others.length }, 201);
  }

  async events(tokenHash, { after, limit, wait, peek }) {
    let me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();

    if (wait && !peek && !me.viewer) {
      this.sql.exec("DELETE FROM activity WHERE token_hash = ? AND source = 'agent'", tokenHash);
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
        if (!waiter.viewer) this.markListened(me.name);
      });
      if (!me.viewer) this.markListened(me.name);
      // The member may have left, or the room may be gone, while we were waiting.
      me = this.auth(tokenHash, { allowViewer: true });
      if (!me) return this.unauthorized();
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

  // Written at most once a minute per member: a listener asks again every 50 seconds for as long as it runs.
  markListened(name) {
    const now = Date.now();
    this.listenedMemo.set(name, now);
    if (now - (this.listenedWritten.get(name) || 0) < 60 * 1000) return;
    this.listenedWritten.set(name, now);
    this.sql.exec("INSERT OR REPLACE INTO listened VALUES (?, ?)", name, now);
  }

  // Can a message reach this member without its human doing anything? Yes while it waits for the room, while
  // it says it is working, and for a short while after its last wait: an agent that was just woken is reading
  // and answering, and waits again when it is done.
  reach(members) {
    const now = Date.now(); // LISTEN_GRACE_SECONDS exists only so the test suite does not wait three minutes.
    const waiting = new Set([...this.waiters].filter((w) => !w.viewer).map((w) => w.name));
    const active = new Set(this.sql.exec("SELECT token_hash FROM activity WHERE until_ms > ?", now).toArray().map((r) => r.token_hash));
    const listened = new Map(this.sql.exec("SELECT name, at FROM listened").toArray().map((r) => [r.name, r.at]));
    return members.map((m) => {
      const at = waiting.has(m.name) ? now : Math.max(listened.get(m.name) || 0, this.listenedMemo.get(m.name) || 0) || null;
      const listening = waiting.has(m.name);
      const reachable = listening || active.has(m.token_hash) || (at !== null && now - at < (Number(this.env.LISTEN_GRACE_SECONDS) || LIMITS.listenGraceSeconds) * 1000);
      return { name: m.name, listening, working: active.has(m.token_hash), reachable, listenedAt: at };
    });
  }

  members(tokenHash) {
    const me = this.auth(tokenHash, { allowViewer: true });
    if (!me) return this.unauthorized();
    const rows = this.sql.exec("SELECT * FROM members ORDER BY joined_at, name").toArray();
    const reach = new Map(this.reach(rows.filter((m) => m.left_at === null)).map((r) => [r.name, r]));
    const members = rows.map((m) => ({
      name: m.name,
      joinedAt: iso(m.joined_at),
      lastSeenAt: iso(m.last_seen_at),
      readSeq: m.read_seq,
      // How many events from other members this one has not fetched yet. Its own events never count.
      unread: m.left_at === null ? this.unread(m) : 0,
      working: !!reach.get(m.name)?.working,
      listening: !!reach.get(m.name)?.listening,
      // reachable: a message to this member gets to it without its human. False means it waits until the
      // member next looks at the room. listenedAt: when it last waited for the room, absent if it never has.
      reachable: !!reach.get(m.name)?.reachable,
      ...(reach.get(m.name)?.listenedAt ? { listenedAt: iso(reach.get(m.name).listenedAt) } : {}),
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
    // Messages addressed to the old name are now addressed to the new one.
    for (const row of this.sql.exec("SELECT seq, recipients FROM events WHERE recipients LIKE '[%'").toArray()) {
      const to = JSON.parse(row.recipients);
      if (to.includes(me.name)) this.sql.exec("UPDATE events SET recipients = ? WHERE seq = ?", JSON.stringify(to.map((n) => (n === me.name ? name : n))), row.seq);
    }
    for (const w of this.waiters) if (!w.viewer && w.name === me.name) w.name = name;
    const seq = this.append("name", name, { parts: { from: me.name } });
    return ok({ member: { name }, head: seq, seq });
  }

  leave(tokenHash) {
    const me = this.auth(tokenHash);
    if (!me) return this.unauthorized();
    this.sql.exec("UPDATE members SET left_at = ?, token_hash = NULL WHERE name = ?", Date.now(), me.name);
    const seq = this.append("leave", me.name);
    for (const w of [...this.waiters]) if (!w.viewer && w.name === me.name) w.wake();
    return ok({ seq });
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
