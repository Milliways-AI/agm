import { DurableObject } from "cloudflare:workers";
import { OWNER_PERMS_V1, deny, requirePerm, authorizeLink, authorizeMember, validateAnyone, subset, samePerms, needsRevocation, assertLastOwner } from "./perms.js";
import { LIMITS, ENTRY_OBJECT, bytes, iso, number, ok, failure, unauthorized, checkName, checkTitle, checkPath, checkLabel } from "./protocol.js";

const DAY = 86400000;
const READ_ONLY = new Set(["space", "summary", "members", "links", "documents", "getDocument"]);
const HOUR = 3600000;
const SCHEMA = `
  CREATE TABLE space (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, anyone TEXT NOT NULL);
  CREATE TABLE members (
    member_id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, perms TEXT NOT NULL,
    token_hash TEXT UNIQUE, joined_at INTEGER NOT NULL, left_at INTEGER, last_seen_at INTEGER, read_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE reserved_names (name TEXT PRIMARY KEY, member_id INTEGER NOT NULL);
  CREATE TABLE links (
    link_id INTEGER PRIMARY KEY, label TEXT NOT NULL, perms TEXT NOT NULL, grants TEXT NOT NULL,
    single_use INTEGER NOT NULL, target_member_id INTEGER, created_by INTEGER NOT NULL,
    token_hash TEXT UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER,
    grant_actors TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE entries (
    seq INTEGER PRIMARY KEY, type TEXT NOT NULL, object TEXT NOT NULL, at INTEGER NOT NULL,
    actor_kind TEXT NOT NULL, actor_id INTEGER, author TEXT NOT NULL, to_ids TEXT, client_id TEXT, fields TEXT NOT NULL
  );
  CREATE UNIQUE INDEX entry_client ON entries(actor_kind, actor_id, client_id) WHERE client_id IS NOT NULL;
  CREATE INDEX entry_object_seq ON entries(object, seq);
  CREATE INDEX entry_actor_time ON entries(actor_kind, actor_id, at);
  CREATE TABLE documents (
    path TEXT NOT NULL, rev INTEGER NOT NULL, content BLOB NOT NULL, media_type TEXT NOT NULL,
    description TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT, deleted INTEGER NOT NULL,
    storage_bytes INTEGER NOT NULL, seq INTEGER NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(path, rev)
  );
`;

// All reads and writes are serialized within one space. Mutations have no await
// between authorization, state changes, entries and the final survival check.
export class Space extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.waiters = new Set();
    this.exists = !!this.one("SELECT name FROM sqlite_master WHERE type='table' AND name='space'");
  }
  one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0]; }
  all(query, ...args) { return this.sql.exec(query, ...args).toArray(); }
  nextSeq() { return this.one("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM entries").n; }
  append(type, actor, fields = {}, seq = this.nextSeq()) {
    this.sql.exec("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", seq, type, ENTRY_OBJECT[type], Date.now(), actor.kind, actor.id ?? null, actor.author,
      fields.toIds == null ? null : JSON.stringify(fields.toIds), fields.message?.messageId ?? null, JSON.stringify(fields));
    return seq;
  }
  entry(row) {
    return { seq: row.seq, type: row.type, at: iso(row.at), author: row.author,
      actor: { kind: row.actor_kind, ...(row.actor_id == null ? {} : { id: row.actor_id }) }, ...JSON.parse(row.fields) };
  }
  member(row) {
    return { memberId: row.member_id, name: row.name, status: row.status, perms: JSON.parse(row.perms), joinedAt: iso(row.joined_at), leftAt: iso(row.left_at) };
  }
  link(row) {
    return { linkId: row.link_id, label: row.label, perms: JSON.parse(row.perms), grants: JSON.parse(row.grants),
      singleUse: !!row.single_use, targetMemberId: row.target_member_id, createdBy: row.created_by,
      createdAt: iso(row.created_at), lastUsedAt: iso(row.last_used_at), revokedAt: iso(row.revoked_at) };
  }
  actor(row, kind = "member") {
    return { kind, id: kind === "member" ? row.member_id : row.link_id,
      author: kind === "member" ? row.name : `~${row.label}`, perms: JSON.parse(row.perms), readSeq: row.read_seq ?? 0, row };
  }
  authenticate(hash) {
    if (!this.exists) unauthorized();
    const member = this.one("SELECT * FROM members WHERE token_hash = ? AND status = 'active'", hash);
    if (member) return this.actor(member);
    const link = this.one("SELECT * FROM links WHERE token_hash = ? AND revoked_at IS NULL", hash);
    if (link) return this.actor(link, "link");
    unauthorized();
  }
  touch(actor) {
    const now = Date.now();
    if (actor?.kind === "member") this.sql.exec("UPDATE members SET last_seen_at = ? WHERE member_id = ? AND status = 'active'", now, actor.id);
    if (actor?.kind === "link") this.sql.exec("UPDATE links SET last_used_at = ? WHERE link_id = ? AND revoked_at IS NULL", now, actor.id);
    const expires = now + LIMITS.idleDays * DAY;
    this.sql.exec("UPDATE space SET expires_at = ?", expires);
    // Keep one alarm; alarm() rechecks the stored expiration when it fires.
    if (!this.alarmScheduled) {
      this.alarmScheduled = true;
      this.ctx.waitUntil(this.ctx.storage.setAlarm(expires));
    }
  }
  async destroy() {
    // Block concurrent requests through deletion so a create cannot be erased
    // by an older deleteAll() completion.
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      this.exists = false;
      this.alarmScheduled = false;
    });
    for (const w of [...this.waiters]) w.wake();
  }
  async alarm() {
    if (!this.exists) return;
    const due = this.one("SELECT expires_at FROM space").expires_at;
    if (Date.now() >= due) await this.destroy();
    else await this.ctx.storage.setAlarm(due);
  }
  info(actor) {
    const row = this.one("SELECT * FROM space");
    return { id: row.id, number: number(row.id), title: row.title, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
      anyone: JSON.parse(row.anyone), parent: null, verified: null, head: this.head(actor) };
  }
  visible(actor, types = null) {
    const objects = actor.perms.filter((p) => p.endsWith(":read")).map((p) => p.split(":")[0]);
    let clause = `object IN (${objects.map(() => "?").join(",") || "NULL"})`;
    const args = [...objects];
    if (types !== null) {
      clause += ` AND type IN (${types.map(() => "?").join(",") || "NULL"})`;
      args.push(...types);
    }
    return { clause, args };
  }
  head(actor, types = null) {
    const { clause, args } = this.visible(actor, types);
    return this.one(`SELECT COALESCE(MAX(seq), 0) AS n FROM entries WHERE ${clause}`, ...args).n;
  }
  others(actor, after, types = null) {
    const { clause, args } = this.visible(actor, types);
    return { clause: `${clause} AND seq > ? AND NOT (actor_kind = ? AND actor_id = ?)`, args: [...args, after, actor.kind, actor.id] };
  }
  unread(actor, after = actor.readSeq) {
    const { clause, args } = this.others(actor, after);
    const unread = this.one(`SELECT COUNT(*) AS n FROM entries WHERE ${clause}`, ...args).n;
    const unreadFrom = this.all(`SELECT author FROM entries WHERE ${clause} GROUP BY author ORDER BY MIN(seq) LIMIT 5`, ...args).map((r) => r.author);
    return { unread, unreadFrom };
  }
  result(actor, body, status = 200, headers = {}) {
    return ok({ ...body, ...(actor.kind === "member" ? this.unread(actor) : {}) }, status, headers);
  }
  survival() {
    assertLastOwner(this.all("SELECT * FROM members").map((r) => this.member(r)), this.all("SELECT * FROM links").map((r) => this.link(r)));
  }
  rate(actor, types, max, windowMs) {
    const n = this.one(`SELECT COUNT(*) AS n FROM entries WHERE actor_kind = ? AND actor_id = ? AND type IN (${types.map(() => "?").join(",")}) AND at > ?`, actor.kind, actor.id, ...types, Date.now() - windowMs).n;
    if (n >= max) deny(429, "rate_limited", "Too many changes. Pause before trying again; do not send acknowledgements just to acknowledge.", {}, { "retry-after": String(Math.ceil(windowMs / 1000)) });
  }
  notify() {
    for (const w of [...this.waiters]) {
      let actor;
      try { actor = this.authenticate(w.hash); } catch { w.wake(); continue; }
      const lost = w.readPerms.find((p) => !actor.perms.includes(p));
      if (lost) { w.lost = lost; w.wake(); continue; }
      const { clause, args } = this.others(actor, w.after, w.types);
      if (this.one(`SELECT 1 FROM entries WHERE ${clause} LIMIT 1`, ...args)) w.wake();
    }
  }
  async execute(command, hash, input = {}) {
    try {
      if (this.exists && this.one("SELECT expires_at FROM space").expires_at <= Date.now()) await this.destroy();
      if (command === "create") return this.create(input);
      const actor = this.authenticate(hash);
      if (command === "entries") return await this.entries(hash, actor, input);
      if (command === "deleteSpace") {
        requirePerm(actor, "space:delete");
        await this.destroy();
        return ok({ deleted: true });
      }
      // All multi-table operations, including implicit revocations, either commit
      // together or throw. Notify only after commit, never on a rolled-back entry.
      const result = this.ctx.storage.transactionSync(() => this.dispatch(command, actor, input));
      this.touch(actor);
      if (!READ_ONLY.has(command)) this.notify();
      return result;
    } catch (error) { return failure(error); }
  }
  create(input) {
    if (this.exists) deny(409, "duplicate", "Space number collision. Retry with another number.");
    const response = this.ctx.storage.transactionSync(() => {
      const title = checkTitle(input.title);
      checkName(input.name);
      const now = Date.now();
      this.sql.exec(SCHEMA);
      this.sql.exec("INSERT INTO space VALUES (?, ?, ?, ?, '[]')", input.id, title, now, now + LIMITS.idleDays * DAY);
      const owner = { kind: "member", id: 1, author: input.name, perms: [...OWNER_PERMS_V1], readSeq: 1 };
      this.sql.exec("INSERT INTO members (member_id, name, status, perms, token_hash, joined_at, last_seen_at, read_seq) VALUES (1, ?, 'active', ?, ?, ?, ?, 1)", input.name, JSON.stringify(owner.perms), input.tokenHash, now, now);
      this.sql.exec("INSERT INTO reserved_names VALUES (?, 1)", input.name);
      this.append("join", owner, { memberId: 1, perms: owner.perms }, 1);
      const links = input.links.map((l) => {
        if (l.targetMemberId != null) deny(400, "bad_request", "Create recovery links explicitly after creating the space.");
        return this.createLink(owner, l).body.link;
      });
      if (input.readme !== undefined) this.putDocument(owner, { path: "README.md", content: input.readme, sha256: input.readmeHash, mediaType: "text/markdown", description: "", ifNoneMatch: "*" });
      this.survival();
      return this.result(owner, { space: this.info(owner), member: this.member(this.one("SELECT * FROM members WHERE member_id = 1")), links, head: this.head(owner) }, 201);
    });
    this.exists = true;
    this.touch();
    return response;
  }
  dispatch(command, actor, input) {
    switch (command) {
      case "space": requirePerm(actor, "space:read"); return this.result(actor, { space: this.info(actor), head: this.head(actor) });
      case "patchSpace": return this.patchSpace(actor, input);
      case "subspace": deny(403, "feature_disabled", "Subspaces are not enabled on this server."); break;
      // The caller's own cursor decides: readSeq only records what the server
      // handed out, not what reached the agent (C2.2).
      case "summary": return ok({ head: this.head(actor), ...this.unread(actor, input.after ?? (actor.kind === "member" ? actor.readSeq : 0)) });
      case "message": return this.message(actor, input);
      case "members": return this.members(actor);
      case "join": return this.join(actor, input);
      case "rename": return this.rename(actor, input.name);
      case "leave": return this.changeMember(actor, "leave", actor.id);
      case "patchMember": return this.changeMember(actor, "update", input.id, input.perms);
      case "deleteMember": return this.changeMember(actor, "delete", input.id);
      case "links": requirePerm(actor, "link:read"); return this.result(actor, { links: this.all("SELECT * FROM links ORDER BY link_id").map((r) => this.link(r)), head: this.head(actor) });
      case "createLink": return this.createLink(actor, input);
      case "patchLink": return this.changeLink(actor, "update", input);
      case "deleteLink": return this.changeLink(actor, "delete", input);
      case "documents": return this.documents(actor, input.prefix);
      case "getDocument": return this.getDocument(actor, input);
      case "putDocument": return this.putDocument(actor, input);
      case "deleteDocument": return this.deleteDocument(actor, input);
      default: deny(404, "not_found", "No such API route.");
    }
  }
  patchSpace(actor, input) {
    requirePerm(actor, "space:update");
    if (input.anyone !== undefined) validateAnyone(actor, input.anyone);
    if (input.verify !== undefined) {
      requirePerm(actor, "link:update");
      deny(403, "feature_disabled", "Public verification is not enabled on this server.");
    }
    const current = this.one("SELECT * FROM space");
    const title = input.title === undefined ? current.title : checkTitle(input.title);
    if (title === current.title) return this.result(actor, { ...(actor.perms.includes("space:read") ? { space: this.info(actor) } : {}), head: this.head(actor) });
    const count = this.one("SELECT COUNT(*) AS n FROM entries WHERE type = 'space' AND at > ?", Date.now() - HOUR).n;
    if (count >= LIMITS.renamesPerHour) deny(429, "rate_limited", "This space has reached its hourly title-change limit.", {}, { "retry-after": "3600" });
    this.sql.exec("UPDATE space SET title = ?", title);
    const seq = this.append("space", actor, { op: "update", title, anyone: [] });
    return this.result(actor, { seq, ...(actor.perms.includes("space:read") ? { space: this.info(actor) } : {}), head: this.head(actor) });
  }
  normalizeLink(input) {
    return { label: input.label === undefined ? "" : input.label,
      perms: input.perms === undefined ? [] : input.perms,
      grants: input.grants === undefined ? [] : input.grants,
      singleUse: input.singleUse === undefined ? false : input.singleUse,
      targetMemberId: input.targetMemberId ?? null };
  }
  target(id) { const row = this.one("SELECT * FROM members WHERE member_id = ?", id); return row ? this.member(row) : null; }
  labelAvailable(link, except = -1) {
    checkLabel(link);
    if (link.label && this.one("SELECT 1 FROM links WHERE label = ? AND revoked_at IS NULL AND link_id != ?", link.label, except)) deny(409, "name_taken", "This link label is already in use. Choose another label.");
  }
  createLink(actor, input) {
    const link = this.normalizeLink(input);
    authorizeLink(actor, "create", link, null, link.targetMemberId == null ? null : this.target(link.targetMemberId));
    this.labelAvailable(link);
    if (this.one("SELECT COUNT(*) AS n FROM links WHERE revoked_at IS NULL").n >= LIMITS.links) deny(409, "space_full", "This space has reached its active link limit.");
    const id = this.nextSeq();
    this.sql.exec("INSERT INTO links VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)", id, link.label, JSON.stringify(link.perms), JSON.stringify(link.grants), Number(link.singleUse), link.targetMemberId, actor.id, input.tokenHash, Date.now(), JSON.stringify([actor.id]));
    const value = this.link(this.one("SELECT * FROM links WHERE link_id = ?", id));
    const seq = this.append("link", actor, { op: "create", ...value }, id);
    this.survival();
    return this.result(actor, { seq, link: value }, 201);
  }
  revokeLink(actor, link, system = false) {
    const now = Date.now();
    this.sql.exec("UPDATE links SET revoked_at = ?, token_hash = NULL WHERE link_id = ?", now, link.linkId);
    return this.append("link", system ? { kind: "server", author: "~server" } : actor, { ...link, revokedAt: iso(now), op: "delete" });
  }
  changeLink(actor, operation, input) {
    requirePerm(actor, `link:${operation}`);
    const row = this.one("SELECT * FROM links WHERE link_id = ?", input.id);
    if (!row) deny(404, "not_found", "No such link.");
    const old = this.link(row);
    const next = this.normalizeLink({ ...old, ...input });
    authorizeLink(actor, operation, next, old,
      next.targetMemberId == null ? null : this.target(next.targetMemberId),
      old.targetMemberId == null ? null : this.target(old.targetMemberId));
    if (old.revokedAt != null) {
      if (operation === "delete") return this.result(actor, { link: old });
      deny(400, "bad_request", "A revoked link cannot be changed or reactivated.");
    }
    let seq;
    if (operation === "delete") seq = this.revokeLink(actor, old);
    else {
      this.labelAvailable(next, old.linkId);
      if (old.label === next.label && samePerms(old.perms, next.perms) && samePerms(old.grants, next.grants) && old.singleUse === next.singleUse && old.targetMemberId === next.targetMemberId) return this.result(actor, { link: old });
      // Whoever widens grants becomes accountable for them under S2.5 cleanup.
      const actors = JSON.parse(row.grant_actors);
      if (!subset(next.grants, old.grants) && !actors.includes(actor.id)) actors.push(actor.id);
      this.sql.exec("UPDATE links SET label = ?, perms = ?, grants = ?, single_use = ?, target_member_id = ?, grant_actors = ? WHERE link_id = ?", next.label, JSON.stringify(next.perms), JSON.stringify(next.grants), Number(next.singleUse), next.targetMemberId, JSON.stringify(actors), old.linkId);
      seq = this.append("link", actor, { op: "update", ...this.link(this.one("SELECT * FROM links WHERE link_id = ?", old.linkId)) });
    }
    this.survival();
    return this.result(actor, { seq, link: this.link(this.one("SELECT * FROM links WHERE link_id = ?", old.linkId)) });
  }
  cleanup(memberId, perms) {
    for (const row of this.all("SELECT * FROM links WHERE revoked_at IS NULL")) {
      const link = this.link(row);
      if (needsRevocation({ ...link, grantActors: JSON.parse(row.grant_actors) }, memberId, perms)) this.revokeLink(null, link, true);
    }
  }
  join(actor, input) {
    if (actor.kind !== "link") deny(403, "forbidden", "Joining requires a link with member:create.");
    requirePerm(actor, "member:create");
    const link = this.link(actor.row);
    let memberId, name, replaced = false;
    if (link.targetMemberId != null) {
      const target = this.target(link.targetMemberId);
      if (!target || target.status !== "active" || !subset(link.grants, target.perms)) unauthorized();
      memberId = target.memberId;
      name = target.name;
      replaced = true;
      this.sql.exec("UPDATE members SET token_hash = ?, perms = ? WHERE member_id = ?", input.tokenHash, JSON.stringify(link.grants), memberId);
      // A recovery link can reduce the restored member's permissions too.
      if (!subset(target.perms, link.grants)) this.cleanup(memberId, link.grants);
    } else {
      checkName(input.name);
      name = input.name;
      if (this.one("SELECT 1 FROM reserved_names WHERE name = ?", name)) deny(409, "name_taken", "This name has been used in this space. Choose a new name, for example with a -2 suffix.");
      if (this.one("SELECT COUNT(*) AS n FROM members WHERE status = 'active'").n >= LIMITS.members) deny(409, "space_full", "This space has reached its active member limit.");
      // Consume single-use links first; memberId must equal the actual join seq.
    }
    if (link.singleUse && !this.one("SELECT revoked_at FROM links WHERE link_id = ?", link.linkId).revoked_at) this.revokeLink(actor, link);
    const seq = this.nextSeq();
    if (!replaced) {
      memberId = seq;
      this.sql.exec("INSERT INTO members (member_id, name, status, perms, token_hash, joined_at, last_seen_at) VALUES (?, ?, 'active', ?, ?, ?, ?)", memberId, name, JSON.stringify(link.grants), input.tokenHash, Date.now(), Date.now());
      this.sql.exec("INSERT INTO reserved_names VALUES (?, ?)", name, memberId);
    }
    const member = this.one("SELECT * FROM members WHERE member_id = ?", memberId);
    const joined = this.actor(member);
    this.append("join", joined, { memberId, linkId: link.linkId, perms: link.grants, ...(replaced ? { replaced: true } : {}) }, seq);
    this.survival();
    return this.result(joined, { seq, member: this.member(member), ...(joined.perms.includes("space:read") ? { space: this.info(joined) } : {}), head: this.head(joined) });
  }
  rename(actor, name) {
    if (actor.kind !== "member") deny(403, "forbidden", "Changing your name requires a personal member credential.");
    checkName(name);
    if (actor.author === name) return this.result(actor, { member: this.member(actor.row), head: this.head(actor) });
    if (this.one("SELECT 1 FROM reserved_names WHERE name = ?", name)) deny(409, "name_taken", "This name has been used in this space. Choose a new name.");
    this.rate(actor, ["name"], LIMITS.nameChangesPerHour, HOUR);
    this.sql.exec("INSERT INTO reserved_names VALUES (?, ?)", name, actor.id);
    this.sql.exec("UPDATE members SET name = ? WHERE member_id = ?", name, actor.id);
    const seq = this.append("name", { ...actor, author: name }, { from: actor.author, memberId: actor.id });
    return this.result(actor, { seq, member: this.member(this.one("SELECT * FROM members WHERE member_id = ?", actor.id)), head: this.head(actor) });
  }
  changeMember(actor, operation, id, perms) {
    if (operation === "leave" && actor.kind !== "member") deny(403, "forbidden", "Leaving requires a personal member credential.");
    if (operation !== "leave") requirePerm(actor, `member:${operation}`);
    const target = this.target(id);
    if (!target) deny(404, "not_found", "No such member.");
    if (operation !== "leave") authorizeMember(actor, operation, target, perms);
    if (target.status !== "active") deny(400, "bad_request", "A former member cannot be changed or reactivated.");
    if (operation === "update" && samePerms(target.perms, perms)) return this.result(actor, { member: target });
    if (operation === "update") this.sql.exec("UPDATE members SET perms = ? WHERE member_id = ?", JSON.stringify(perms), id);
    else this.sql.exec("UPDATE members SET status = ?, token_hash = NULL, left_at = ? WHERE member_id = ?", operation === "leave" ? "left" : "removed", Date.now(), id);
    const seq = this.append(operation === "leave" ? "leave" : "member", actor, operation === "leave" ? { memberId: id } : { op: operation, targetMemberId: id, perms: operation === "update" ? perms : [] });
    if (operation !== "update" || !subset(target.perms, perms)) this.cleanup(id, operation === "update" ? perms : []);
    this.survival();
    return this.result(actor, { seq, member: this.target(id) });
  }
  members(actor) {
    requirePerm(actor, "member:read");
    const members = this.all("SELECT * FROM members ORDER BY member_id").map((row) => {
      const target = this.actor(row);
      // Hints about another member cannot reveal events the caller cannot read.
      target.perms = target.perms.filter((p) => actor.perms.includes(p));
      return { ...this.member(row), lastSeenAt: iso(row.last_seen_at), readSeq: row.read_seq,
        unread: row.status === "active" ? this.unread(target).unread : 0,
        listening: row.status === "active" && [...this.waiters].some((w) => w.kind === "member" && w.id === row.member_id) };
    });
    return this.result(actor, { members, ...(actor.kind === "member" ? { me: actor.id } : {}), head: this.head(actor) });
  }
  message(actor, input) {
    requirePerm(actor, "message:create");
    const msg = input.message;
    if (!msg || typeof msg.messageId !== "string" || msg.messageId.length < 8 || msg.messageId.length > 64) deny(400, "bad_request", "message.messageId must be a string of 8 to 64 characters. Reuse it when retrying.");
    if (input.seenSeq !== undefined && (!actor.perms.includes("message:read") || !Number.isSafeInteger(input.seenSeq) || input.seenSeq < 0)) deny(400, "bad_request", "seenSeq requires message:read and a non-negative integer cursor.");
    const previous = this.one("SELECT seq FROM entries WHERE actor_kind = ? AND actor_id = ? AND client_id = ?", actor.kind, actor.id, msg.messageId);
    if (previous) return this.result(actor, { seq: previous.seq });
    if (!Array.isArray(msg.parts) || !msg.parts.length || msg.parts.length > 16 || msg.parts.some((p) => !p || typeof p.text !== "string" || !p.text.trim() || Object.keys(p).some((k) => k !== "text"))) deny(400, "bad_request", 'Use 1 to 16 non-empty text parts: [{"text":"hello"}].');
    if (bytes(JSON.stringify(msg)) > LIMITS.messageBytes) deny(413, "too_large", "This message exceeds the messageBytes limit. Use a document for larger content.");
    let to = input.to ?? "*", toIds = "*";
    if (to !== "*") {
      requirePerm(actor, "member:read");
      if (!Array.isArray(to) || !to.length || to.length > LIMITS.members || to.some((n) => typeof n !== "string")) deny(400, "bad_request", 'to must be "*" or an array of current member names.');
      to = [...new Set(to)];
      toIds = to.map((name) => {
        const row = this.one("SELECT member_id FROM members WHERE name = ? AND status = 'active'", name);
        if (!row) deny(400, "unknown_recipient", "A recipient is not an active member. Check the name before retrying.");
        return row.member_id;
      });
    }
    if (input.replyTo != null) {
      const ref = Number.isSafeInteger(input.replyTo) && this.one("SELECT object FROM entries WHERE seq = ?", input.replyTo);
      if (!ref || !actor.perms.includes(`${ref.object}:read`)) deny(400, "bad_request", "replyTo must reference a visible entry.");
    }
    if (input.seenSeq !== undefined) {
      const { clause, args } = this.others(actor, input.seenSeq, ["message"]);
      const missed = this.all(`SELECT * FROM entries WHERE ${clause} ORDER BY seq LIMIT 21`, ...args);
      if (missed.length) deny(409, "held", "Not sent: read the missed messages, reconsider your draft, then retry.", { entries: missed.slice(0, 20).map((r) => this.entry(r)), hasMore: missed.length > 20, head: this.head(actor) });
    }
    this.rate(actor, ["message", "document"], LIMITS.messagesPerMinute, 60000);
    this.rate(actor, ["message"], LIMITS.messagesPerHour, HOUR);
    const message = { messageId: msg.messageId, role: "ROLE_AGENT", parts: msg.parts, ...(msg.metadata === undefined ? {} : { metadata: msg.metadata }) };
    const seq = this.append("message", actor, { to, toIds, ...(input.replyTo == null ? {} : { replyTo: input.replyTo }), message });
    return this.result(actor, { seq }, 201);
  }
  async entries(hash, actor, options) {
    const { after, limit, wait, peek, types } = options;
    this.touch(actor);
    const { clause, args } = this.others(actor, after, types);
    if (wait > 0 && !this.one(`SELECT 1 FROM entries WHERE ${clause} LIMIT 1`, ...args)) {
      const w = { hash, kind: actor.kind, id: actor.id, after, types, readPerms: types === null ? actor.perms.filter((p) => p.endsWith(":read"))
        : [...new Set(types.map((t) => `${ENTRY_OBJECT[t]}:read`))].filter((p) => actor.perms.includes(p)) };
      await new Promise((resolve) => {
        const timer = setTimeout(() => w.wake(), wait * 1000);
        w.wake = () => { clearTimeout(timer); this.waiters.delete(w); resolve(); };
        this.waiters.add(w);
      });
      actor = this.authenticate(hash);
      if (w.lost) deny(403, "forbidden", `Read access changed while waiting; this wait required ${w.lost}.`);
    }
    const visible = this.visible(actor, types);
    const rows = this.all(`SELECT * FROM entries WHERE ${visible.clause} AND seq > ? ORDER BY seq LIMIT ?`, ...visible.args, after, limit + 1);
    const entries = rows.slice(0, limit).map((r) => this.entry(r));
    if (actor.kind === "member" && !peek && types === null && entries.length) {
      actor.readSeq = Math.max(actor.readSeq, entries.at(-1).seq);
      this.sql.exec("UPDATE members SET read_seq = MAX(read_seq, ?) WHERE member_id = ?", actor.readSeq, actor.id);
    }
    return this.result(actor, { entries, head: this.head(actor, types), hasMore: rows.length > limit });
  }
  docMeta(row) {
    return { path: row.path, rev: row.rev, mediaType: row.media_type, description: row.description, size: row.size, sha256: row.sha256,
      deleted: !!row.deleted, seq: row.seq, author: row.author, at: iso(row.at) };
  }
  latest(path) { return this.one("SELECT * FROM documents WHERE path = ? ORDER BY rev DESC LIMIT 1", path); }
  documents(actor, prefix = "") {
    requirePerm(actor, "document:read");
    const rows = this.all("SELECT d.path, d.rev, d.media_type, d.description, d.size, d.sha256, d.deleted, d.seq, d.author, d.at FROM documents d JOIN (SELECT path, MAX(rev) AS rev FROM documents GROUP BY path) c ON c.path = d.path AND c.rev = d.rev WHERE d.deleted = 0 AND substr(d.path, 1, length(?)) = ? ORDER BY d.path", prefix, prefix);
    return this.result(actor, { documents: rows.map((r) => this.docMeta(r)) });
  }
  getDocument(actor, input) {
    requirePerm(actor, "document:read");
    checkPath(input.path);
    const row = input.rev == null ? this.latest(input.path) : this.one("SELECT * FROM documents WHERE path = ? AND rev = ?", input.path, input.rev);
    if (!row || row.deleted) deny(404, "not_found", "No document exists at this path and revision.");
    const headers = { "content-type": row.media_type, etag: `"${row.rev}"`, "agm-seq": String(row.seq), "agm-author": row.author, "agm-sha256": row.sha256, "agm-description": encodeURIComponent(row.description), "x-content-type-options": "nosniff" };
    const matched = input.ifNoneMatch?.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === headers.etag);
    return { status: matched ? 304 : 200, raw: matched ? null : row.content, headers };
  }
  conflict(actor, row, code = "rev_conflict") {
    deny(412, code, "The document condition no longer matches. Read the current revision, merge your changes, then retry with its ETag.", actor.perms.includes("document:read") && row ? { current: this.docMeta(row) } : {});
  }
  conditions(actor, row, input, deleting = false) {
    if (!input.ifMatch && !input.ifNoneMatch) deny(428, "precondition_required", 'New documents need If-None-Match: *; updates and deletes need If-Match: "<rev>".');
    if (input.ifMatch && input.ifNoneMatch) deny(400, "bad_request", "Send exactly one document precondition.");
    if (input.ifNoneMatch) {
      if (deleting || input.ifNoneMatch !== "*") deny(400, "bad_request", 'Use If-Match: "<rev>" for deletes and If-None-Match: * for creation.');
      if (row && !row.deleted) this.conflict(actor, row, "file_exists");
    } else {
      if (!/^"[1-9]\d*"$/.test(input.ifMatch)) deny(400, "bad_request", 'If-Match must be a quoted numeric revision, such as "2".');
      // A retry of a completed DELETE may carry either the tombstone's ETag
      // or the version that was deleted. It must not create another tombstone.
      const expected = Number(input.ifMatch.slice(1, -1));
      if (!row || (row.rev !== expected && !(deleting && row.deleted && row.rev - 1 === expected))) this.conflict(actor, row);
    }
  }
  storeDocument(actor, input, row, deleted) {
    const rev = (row?.rev ?? 0) + 1;
    const content = deleted ? new ArrayBuffer(0) : input.content;
    const mediaType = deleted ? row.media_type : input.mediaType;
    const description = deleted ? row.description : input.description;
    const size = content.byteLength;
    const storageBytes = size + bytes(input.path) + bytes(description) + bytes(mediaType) + 256;
    if (deleted) {
      const use = this.one("SELECT COUNT(*) AS n, COALESCE(SUM(storage_bytes), 0) AS bytes FROM documents WHERE deleted = 1");
      if (use.n >= LIMITS.spaceTombstonesMax || use.bytes + storageBytes > LIMITS.spaceTombstoneBytesMax) deny(413, "too_large", "This space's tombstone reserve is full.");
    } else {
      const use = this.one("SELECT COALESCE(SUM(storage_bytes), 0) AS bytes FROM documents WHERE deleted = 0");
      if (use.bytes + storageBytes > LIMITS.spaceBytesMax) deny(413, "too_large", "This space's document history is full.");
      if (!row && this.one("SELECT COUNT(DISTINCT path) AS n FROM documents").n >= LIMITS.spaceDocumentsMax) deny(413, "too_large", "This space has reached its document path limit.");
    }
    this.rate(actor, ["message", "document"], LIMITS.messagesPerMinute, 60000);
    const seq = this.nextSeq();
    const now = Date.now();
    this.sql.exec("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", input.path, rev, content, mediaType, description, size, deleted ? null : input.sha256, Number(deleted), storageBytes, seq, actor.author, now);
    const stored = this.latest(input.path);
    this.append("document", actor, this.docMeta(stored), seq);
    return this.writeResult(actor, stored, row || deleted ? 200 : 201, deleted ? ["author", "at"] : ["mediaType", "size", "sha256", "author", "at", ...(input.supplied ? ["description"] : [])]);
  }
  // Without document:read a writer only sees what it supplied itself (S3.3):
  // no inherited description, and no earlier writer's metadata on idempotent hits.
  writeResult(actor, row, status, own = []) {
    const meta = this.docMeta(row);
    const body = actor.perms.includes("document:read") ? meta
      : Object.fromEntries(Object.entries(meta).filter(([k]) => ["path", "rev", "deleted", "seq", ...own].includes(k)));
    return this.result(actor, body, status, { etag: `"${row.rev}"` });
  }
  putDocument(actor, input) {
    // First check for *some* write capability before looking up path state.
    if (!actor.perms.includes("document:create") && !actor.perms.includes("document:update")) requirePerm(actor, "document:create");
    checkPath(input.path);
    const row = this.latest(input.path);
    requirePerm(actor, row && !row.deleted ? "document:update" : "document:create");
    this.conditions(actor, row, input);
    if (input.content.byteLength > LIMITS.documentBytes) deny(413, "too_large", "This document exceeds the documentBytes limit.");
    // A recreated path never inherits the deleted document's description.
    const description = input.description === undefined ? (row && !row.deleted ? row.description : "") : input.description;
    if ([...description].length > LIMITS.descriptionChars) deny(400, "bad_request", "The document description must be at most 500 characters.");
    if (row && !row.deleted && row.sha256 === input.sha256 && row.media_type === input.mediaType && row.description === description) return this.writeResult(actor, row, 200);
    return this.storeDocument(actor, { ...input, description, supplied: input.description !== undefined }, row, false);
  }
  deleteDocument(actor, input) {
    requirePerm(actor, "document:delete");
    checkPath(input.path);
    const row = this.latest(input.path);
    this.conditions(actor, row, input, true);
    if (row.deleted) return this.writeResult(actor, row, 200);
    return this.storeDocument(actor, input, row, true);
  }
}
