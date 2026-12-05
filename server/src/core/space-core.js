// Portable v1 Space state machine. Zero Cloudflare or Node-specific imports.
// Works on both single-file Node SQLite (node:sqlite) and Cloudflare Durable Objects SQLite.
import {
  OWNER_PERMS_V1,
  MAILBOX_VISITOR_PERMS_V1,
  deny,
  requirePerm,
  authorizeLink,
  authorizeMember,
  validateAnyone,
  subset,
  samePerms,
  needsRevocation,
  assertLastOwner,
} from "./perms.js";
import {
  LIMITS,
  ENTRY_OBJECT,
  bytes,
  iso,
  number,
  ok,
  failure,
  unauthorized,
  checkName,
  checkHuman,
  checkTitle,
  checkVerify,
  checkPath,
  checkLabel,
} from "./protocol.js";

const DAY = 86400000;
const HOUR = 3600000;
const READ_ONLY = new Set(["space", "summary", "members", "links", "documents", "getDocument", "activity", "publicSnapshot"]);

export const SPACE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS spaces (
    space_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    anyone TEXT NOT NULL DEFAULT '[]',
    verify TEXT NOT NULL DEFAULT '[]',
    parent_id TEXT
  );
  CREATE INDEX IF NOT EXISTS spaces_parent ON spaces(parent_id);

  CREATE TABLE IF NOT EXISTS space_members (
    space_id TEXT NOT NULL,
    member_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    human TEXT,
    status TEXT NOT NULL,
    perms TEXT NOT NULL,
    token_hash TEXT UNIQUE,
    parent_member_id INTEGER,
    joined_at INTEGER NOT NULL,
    left_at INTEGER,
    last_seen_at INTEGER,
    read_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (space_id, member_id)
  );
  CREATE INDEX IF NOT EXISTS space_members_token ON space_members(token_hash);

  CREATE TABLE IF NOT EXISTS space_reserved_names (
    space_id TEXT NOT NULL,
    name TEXT NOT NULL,
    member_id INTEGER NOT NULL,
    PRIMARY KEY (space_id, name)
  );

  CREATE TABLE IF NOT EXISTS space_links (
    space_id TEXT NOT NULL,
    link_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    human TEXT,
    perms TEXT NOT NULL,
    grants TEXT NOT NULL,
    single_use INTEGER NOT NULL,
    target_member_id INTEGER,
    created_by INTEGER NOT NULL,
    token_hash TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    grant_actors TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (space_id, link_id)
  );
  CREATE INDEX IF NOT EXISTS space_links_token ON space_links(token_hash);

  CREATE TABLE IF NOT EXISTS space_entries (
    space_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    object TEXT NOT NULL,
    at INTEGER NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id INTEGER,
    author TEXT NOT NULL,
    to_ids TEXT,
    client_id TEXT,
    fields TEXT NOT NULL,
    PRIMARY KEY (space_id, seq)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS space_entry_client
    ON space_entries(space_id, actor_kind, actor_id, client_id) WHERE client_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS space_entry_object_seq ON space_entries(space_id, object, seq);
  CREATE INDEX IF NOT EXISTS space_entry_actor_time ON space_entries(space_id, actor_kind, actor_id, at);

  CREATE TABLE IF NOT EXISTS space_documents (
    space_id TEXT NOT NULL,
    path TEXT NOT NULL,
    rev INTEGER NOT NULL,
    content BLOB NOT NULL,
    media_type TEXT NOT NULL,
    description TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    deleted INTEGER NOT NULL,
    storage_bytes INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    author TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (space_id, path, rev)
  );

  CREATE TABLE IF NOT EXISTS space_activity (
    space_id TEXT NOT NULL,
    member_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (space_id, member_id, source)
  );
`;

export class SpaceCore {
  constructor(storage, spaceId, opts = {}) {
    this.storage = storage;
    this.sql = storage.sql;
    this.spaceId = spaceId;
    this.waiters = opts.waiters || new Set();
    this.allowAnyone = opts.allowAnyone !== false;
    this.runtime = opts.runtime || null;
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  all(query, ...args) {
    return this.sql.exec(query, ...args).toArray();
  }

  spaceRow() {
    return this.one("SELECT * FROM spaces WHERE space_id = ?", this.spaceId);
  }

  exists() {
    return !!this.spaceRow();
  }

  nextSeq() {
    return this.one("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM space_entries WHERE space_id = ?", this.spaceId).n;
  }

  append(type, actor, fields = {}, seq = this.nextSeq()) {
    this.sql.exec(
      "INSERT INTO space_entries (space_id, seq, type, object, at, actor_kind, actor_id, author, to_ids, client_id, fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      this.spaceId,
      seq,
      type,
      ENTRY_OBJECT[type],
      Date.now(),
      actor.kind,
      actor.id ?? null,
      actor.author,
      fields.toIds == null ? null : JSON.stringify(fields.toIds),
      fields.message?.messageId ?? null,
      JSON.stringify(fields),
    );
    return seq;
  }

  entry(row) {
    return {
      seq: row.seq,
      type: row.type,
      at: iso(row.at),
      author: row.author,
      actor: { kind: row.actor_kind, ...(row.actor_id == null ? {} : { id: row.actor_id }) },
      ...JSON.parse(row.fields),
    };
  }

  member(row) {
    return {
      memberId: row.member_id,
      name: row.name,
      ...(row.human ? { human: row.human } : { human: null }),
      status: row.status,
      perms: JSON.parse(row.perms),
      joinedAt: iso(row.joined_at),
      leftAt: iso(row.left_at),
    };
  }

  link(row) {
    return {
      linkId: row.link_id,
      label: row.label,
      human: row.human ?? null,
      perms: JSON.parse(row.perms),
      grants: JSON.parse(row.grants),
      singleUse: !!row.single_use,
      targetMemberId: row.target_member_id,
      createdBy: row.created_by,
      createdAt: iso(row.created_at),
      lastUsedAt: iso(row.last_used_at),
      revokedAt: iso(row.revoked_at),
    };
  }

  actor(row, kind = "member") {
    return {
      kind,
      id: kind === "member" ? row.member_id : row.link_id,
      author: kind === "member" ? row.name : `~${row.label}`,
      human: row.human ?? null,
      perms: JSON.parse(row.perms),
      readSeq: row.read_seq ?? 0,
      row,
    };
  }

  authenticate(hash) {
    const space = this.spaceRow();
    if (!space) unauthorized();
    if (hash) {
      const member = this.one(
        "SELECT * FROM space_members WHERE space_id = ? AND token_hash = ? AND status = 'active'",
        this.spaceId,
        hash,
      );
      if (member) return this.actor(member, "member");
      const link = this.one(
        "SELECT * FROM space_links WHERE space_id = ? AND token_hash = ? AND revoked_at IS NULL",
        this.spaceId,
        hash,
      );
      if (link) return this.actor(link, "link");
      unauthorized();
    }
    // Anonymous caller: only allowed if space has non-empty anyone perms and server enables anyone.
    if (!this.allowAnyone) unauthorized();
    const anyone = JSON.parse(space.anyone || "[]");
    if (!anyone.length) unauthorized();
    return { kind: "anyone", id: null, author: "~anyone", human: null, perms: anyone, readSeq: 0, row: null };
  }

  touch(actor) {
    const now = Date.now();
    if (actor?.kind === "member") {
      this.sql.exec(
        "UPDATE space_members SET last_seen_at = ? WHERE space_id = ? AND member_id = ? AND status = 'active'",
        now,
        this.spaceId,
        actor.id,
      );
    } else if (actor?.kind === "link") {
      this.sql.exec(
        "UPDATE space_links SET last_used_at = ? WHERE space_id = ? AND link_id = ? AND revoked_at IS NULL",
        now,
        this.spaceId,
        actor.id,
      );
    }
    const expires = now + LIMITS.idleDays * DAY;
    this.sql.exec("UPDATE spaces SET expires_at = ? WHERE space_id = ?", expires, this.spaceId);
    if (this.storage.setAlarm) this.storage.setAlarm(expires);
  }

  async destroy() {
    const doDelete = () => {
      this.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM space_activity WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM space_documents WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM space_entries WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM space_links WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM space_reserved_names WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM space_members WHERE space_id = ?", this.spaceId);
        this.sql.exec("DELETE FROM spaces WHERE space_id = ?", this.spaceId);
      });
    };
    if (this.storage.blockConcurrencyWhile) {
      await this.storage.blockConcurrencyWhile(async () => doDelete());
    } else {
      doDelete();
    }
    for (const w of [...this.waiters]) w.wake();
  }

  info(actor) {
    const row = this.spaceRow();
    const anyone = JSON.parse(row.anyone || "[]");
    const verify = JSON.parse(row.verify || "[]");
    const base = {
      id: row.space_id,
      number: number(row.space_id),
      title: row.title,
      anyone,
      verify,
      parent: row.parent_id ? { id: row.parent_id, number: number(row.parent_id) } : null,
      head: this.head(actor),
    };
    if (actor.kind !== "anyone") {
      base.createdAt = iso(row.created_at);
      base.expiresAt = iso(row.expires_at);
    }
    return base;
  }

  visible(actor, types = null) {
    const objects = actor.perms.filter((p) => p.endsWith(":read")).map((p) => p.split(":")[0]);
    let clause = `space_id = ? AND object IN (${objects.map(() => "?").join(",") || "NULL"})`;
    const args = [this.spaceId, ...objects];
    if (types !== null) {
      clause += ` AND type IN (${types.map(() => "?").join(",") || "NULL"})`;
      args.push(...types);
    }
    return { clause, args };
  }

  head(actor, types = null) {
    const { clause, args } = this.visible(actor, types);
    return this.one(`SELECT COALESCE(MAX(seq), 0) AS n FROM space_entries WHERE ${clause}`, ...args).n;
  }

  others(actor, after, types = null) {
    const { clause, args } = this.visible(actor, types);
    if (actor.kind === "anyone") {
      return { clause: `${clause} AND seq > ?`, args: [...args, after] };
    }
    return {
      clause: `${clause} AND seq > ? AND NOT (actor_kind = ? AND actor_id = ?)`,
      args: [...args, after, actor.kind, actor.id],
    };
  }

  unread(actor, after = actor.readSeq) {
    const { clause, args } = this.others(actor, after);
    const unread = this.one(`SELECT COUNT(*) AS n FROM space_entries WHERE ${clause}`, ...args).n;
    const unreadFrom = this.all(
      `SELECT author FROM space_entries WHERE ${clause} GROUP BY author ORDER BY MIN(seq) LIMIT 5`,
      ...args,
    ).map((r) => r.author);
    return { unread, unreadFrom };
  }

  result(actor, body, status = 200, headers = {}) {
    return ok({ ...body, ...(actor.kind === "member" ? this.unread(actor) : {}) }, status, headers);
  }

  survival() {
    const row = this.spaceRow();
    // Mailbox child spaces are owned by their parent space's owner, so a local full owner is not required.
    if (row?.parent_id) return;
    assertLastOwner(
      this.all("SELECT * FROM space_members WHERE space_id = ?", this.spaceId).map((r) => this.member(r)),
      this.all("SELECT * FROM space_links WHERE space_id = ?", this.spaceId).map((r) => this.link(r)),
    );
  }

  rate(actor, types, max, windowMs) {
    if (actor.kind === "anyone") return;
    const n = this.one(
      `SELECT COUNT(*) AS n FROM space_entries WHERE space_id = ? AND actor_kind = ? AND actor_id = ? AND type IN (${types.map(() => "?").join(",")}) AND at > ?`,
      this.spaceId,
      actor.kind,
      actor.id,
      ...types,
      Date.now() - windowMs,
    ).n;
    if (n >= max) {
      deny(
        429,
        "rate_limited",
        "Too many changes. Pause before trying again; do not send acknowledgements just to acknowledge.",
        {},
        { "retry-after": String(Math.ceil(windowMs / 1000)) },
      );
    }
  }

  claimedHumans() {
    const set = new Set();
    for (const r of this.all("SELECT DISTINCT human FROM space_members WHERE space_id = ? AND status = 'active' AND human IS NOT NULL", this.spaceId)) {
      if (r.human) set.add(r.human);
    }
    for (const r of this.all("SELECT DISTINCT human FROM space_links WHERE space_id = ? AND revoked_at IS NULL AND human IS NOT NULL", this.spaceId)) {
      if (r.human) set.add(r.human);
    }
    return set;
  }

  enforceHumanPrefix(name, expectedHuman) {
    const prefix = name.split("-")[0];
    if (expectedHuman) {
      if (!name.startsWith(`${expectedHuman}-`)) {
        deny(400, "bad_name", `Members bound to human "${expectedHuman}" must use a name starting with "${expectedHuman}-".`);
      }
      return;
    }
    // Prevent impersonation: if any active link or active member has claimed `human = prefix`,
    // callers without that human binding cannot grab `<prefix>-*`.
    if (this.claimedHumans().has(prefix)) {
      deny(
        403,
        "human_reserved",
        `The prefix "${prefix}-" is reserved for links endorsed with human "${prefix}" in this space.`,
      );
    }
  }

  notify() {
    for (const w of [...this.waiters]) {
      let actor;
      try {
        actor = this.authenticate(w.hash);
      } catch {
        w.wake();
        continue;
      }
      const lost = w.readPerms.find((p) => !actor.perms.includes(p));
      if (lost) {
        w.lost = lost;
        w.wake();
        continue;
      }
      const { clause, args } = this.others(actor, w.after, w.types);
      if (this.one(`SELECT 1 FROM space_entries WHERE ${clause} LIMIT 1`, ...args)) {
        w.wake();
      }
    }
  }

  async execute(command, hash, input = {}) {
    try {
      const sp = this.spaceRow();
      if (sp && sp.expires_at <= Date.now()) await this.destroy();

      if (command === "create") return this.create(input);
      if (command === "publicSnapshot") return ok(this.publicSnapshot());
      if (command === "parentJoin") {
        const res = this.storage.transactionSync(() => this.joinFromParent(input));
        this.touch(null);
        this.notify();
        return res;
      }
      if (command === "verifyParentResponder") {
        return ok(this.verifyParentResponder(hash));
      }

      const actor = this.authenticate(hash);
      if (command === "entries") return await this.entries(hash, actor, input);
      if (command === "deleteSpace") {
        requirePerm(actor, "space:delete");
        await this.destroy();
        return ok({ deleted: true });
      }
      if (command === "subspace") {
        return await this.createSubspace(actor, input);
      }

      const result = this.storage.transactionSync(() => this.dispatch(command, actor, input));
      if (actor.kind !== "anyone") this.touch(actor);
      if (!READ_ONLY.has(command)) this.notify();
      return result;
    } catch (error) {
      return failure(error);
    }
  }

  verifyParentResponder(hash) {
    if (!hash) return { valid: false, allowed: false };
    const sp = this.spaceRow();
    if (!sp) return { valid: false, allowed: false };
    const member = this.one(
      "SELECT * FROM space_members WHERE space_id = ? AND token_hash = ? AND status = 'active'",
      this.spaceId,
      hash,
    );
    if (!member) return { valid: false, allowed: false };
    const perms = JSON.parse(member.perms);
    // Only parent members explicitly granted `space:create` may enter mailbox subspaces,
    // and their permissions inside the child space are strictly bounded by their parent perms.
    const allowed = perms.includes("space:create");
    return { valid: true, allowed, memberId: member.member_id, name: member.name, human: member.human ?? null, perms };
  }

  create(input) {
    if (this.exists()) deny(409, "duplicate", "Space number collision. Retry with another number.");
    const response = this.storage.transactionSync(() => {
      const title = checkTitle(input.title);
      checkName(input.name);
      const ownerHuman = checkHuman(input.human);
      if (ownerHuman && !input.name.startsWith(`${ownerHuman}-`)) {
        deny(400, "bad_name", `Owner name must start with "${ownerHuman}-" when human is set.`);
      }
      const anyone = input.anyone === undefined ? [] : input.anyone;
      if (anyone.length) validateAnyone({ perms: OWNER_PERMS_V1 }, anyone, this.allowAnyone);
      const verify = input.verify === undefined ? [] : checkVerify(input.verify);
      if (verify.length && !this.allowAnyone) {
        deny(403, "feature_disabled", "Public verification is not enabled on this server.");
      }

      const now = Date.now();
      this.sql.exec(
        "INSERT INTO spaces (space_id, title, created_at, expires_at, anyone, verify, parent_id) VALUES (?, ?, ?, ?, ?, ?, NULL)",
        this.spaceId,
        title,
        now,
        now + LIMITS.idleDays * DAY,
        JSON.stringify(anyone),
        JSON.stringify(verify),
      );
      const owner = { kind: "member", id: 1, author: input.name, human: ownerHuman, perms: [...OWNER_PERMS_V1], readSeq: 1 };
      this.sql.exec(
        "INSERT INTO space_members (space_id, member_id, name, human, status, perms, token_hash, joined_at, last_seen_at, read_seq) VALUES (?, 1, ?, ?, 'active', ?, ?, ?, ?, 1)",
        this.spaceId,
        input.name,
        ownerHuman,
        JSON.stringify(owner.perms),
        input.tokenHash,
        now,
        now,
      );
      this.sql.exec("INSERT INTO space_reserved_names (space_id, name, member_id) VALUES (?, ?, 1)", this.spaceId, input.name);
      this.append("join", owner, { memberId: 1, ...(ownerHuman ? { human: ownerHuman } : {}), perms: owner.perms }, 1);

      const links = (input.links || []).map((l) => {
        if (l.targetMemberId != null) deny(400, "bad_request", "Create recovery links explicitly after creating the space.");
        return this.createLink(owner, l).body.link;
      });
      if (input.readme !== undefined) {
        this.putDocument(owner, {
          path: "README.md",
          content: input.readme,
          sha256: input.readmeHash,
          mediaType: "text/markdown",
          description: "",
          ifNoneMatch: "*",
        });
      }
      this.survival();
      const memberRow = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = 1", this.spaceId);
      return this.result(
        owner,
        { space: this.info(owner), member: this.member(memberRow), links, head: this.head(owner) },
        201,
      );
    });
    this.touch(null);
    return response;
  }

  dispatch(command, actor, input) {
    switch (command) {
      case "space": {
        if (actor.kind === "anyone") {
          // Any public space exposes its minimal public info without private timestamps.
          return ok({ space: this.info(actor), head: this.head(actor) });
        }
        requirePerm(actor, "space:read");
        return this.result(actor, { space: this.info(actor), head: this.head(actor) });
      }
      case "patchSpace":
        return this.patchSpace(actor, input);
      case "summary":
        if (actor.kind === "anyone") {
          return ok({ head: this.head(actor), ...this.unread(actor, input.after ?? 0) });
        }
        return ok({ head: this.head(actor), ...this.unread(actor, input.after ?? (actor.kind === "member" ? actor.readSeq : 0)) });
      case "message":
        return this.message(actor, input);
      case "activity":
        return this.activity(actor, input);
      case "members":
        return this.members(actor);
      case "join":
        return this.join(actor, input);
      case "rename":
        return this.rename(actor, input.name);
      case "leave":
        return this.changeMember(actor, "leave", actor.id);
      case "patchMember":
        return this.changeMember(actor, "update", input.id, input.perms);
      case "deleteMember":
        return this.changeMember(actor, "delete", input.id);
      case "links":
        requirePerm(actor, "link:read");
        return this.result(actor, {
          links: this.all("SELECT * FROM space_links WHERE space_id = ? ORDER BY link_id", this.spaceId).map((r) => this.link(r)),
          head: this.head(actor),
        });
      case "createLink":
        return this.createLink(actor, input);
      case "patchLink":
        return this.changeLink(actor, "update", input);
      case "deleteLink":
        return this.changeLink(actor, "delete", input);
      case "documents":
        return this.documents(actor, input.prefix);
      case "getDocument":
        return this.getDocument(actor, input);
      case "putDocument":
        return this.putDocument(actor, input);
      case "deleteDocument":
        return this.deleteDocument(actor, input);
      default:
        deny(404, "not_found", "No such API route.");
    }
  }

  patchSpace(actor, input) {
    requirePerm(actor, "space:update");
    const current = this.spaceRow();
    const curAnyone = JSON.parse(current.anyone || "[]");
    const curVerify = JSON.parse(current.verify || "[]");

    let nextAnyone = curAnyone;
    if (input.anyone !== undefined) {
      if (current.parent_id && Array.isArray(input.anyone) && input.anyone.length > 0) {
        deny(403, "forbidden", "Mailbox subspaces cannot be made public.");
      }
      validateAnyone(actor, input.anyone, this.allowAnyone);
      nextAnyone = [...input.anyone];
    }

    let nextVerify = curVerify;
    if (input.verify !== undefined) {
      requirePerm(actor, "link:update");
      if (!this.allowAnyone) deny(403, "feature_disabled", "Public verification is not enabled on this server.");
      nextVerify = checkVerify(input.verify);
    }

    const title = input.title === undefined ? current.title : checkTitle(input.title);
    const changedTitle = title !== current.title;
    const changedAnyone = !samePerms(curAnyone, nextAnyone);
    const changedVerify = JSON.stringify(curVerify) !== JSON.stringify(nextVerify);

    if (!changedTitle && !changedAnyone && !changedVerify) {
      return this.result(actor, { ...(actor.perms.includes("space:read") ? { space: this.info(actor) } : {}), head: this.head(actor) });
    }
    if (changedTitle) {
      const count = this.one(
        "SELECT COUNT(*) AS n FROM space_entries WHERE space_id = ? AND type = 'space' AND at > ?",
        this.spaceId,
        Date.now() - HOUR,
      ).n;
      if (count >= LIMITS.renamesPerHour) {
        deny(429, "rate_limited", "This space has reached its hourly update limit.", {}, { "retry-after": "3600" });
      }
    }

    this.sql.exec(
      "UPDATE spaces SET title = ?, anyone = ?, verify = ? WHERE space_id = ?",
      title,
      JSON.stringify(nextAnyone),
      JSON.stringify(nextVerify),
      this.spaceId,
    );
    const seq = this.append("space", actor, { op: "update", title, anyone: nextAnyone, verify: nextVerify });
    return this.result(actor, { seq, ...(actor.perms.includes("space:read") ? { space: this.info(actor) } : {}), head: this.head(actor) });
  }

  async createSubspace(actor, input) {
    requirePerm(actor, "space:create");
    const parent = this.spaceRow();
    if (parent.parent_id) {
      deny(403, "forbidden", "Nested subspaces are not allowed; mailboxes are single-level only.");
    }
    if (!this.runtime || !this.runtime.allocateSubspace) {
      deny(403, "feature_disabled", "Subspaces are not enabled on this server.");
    }
    const title = checkTitle(input.title);
    checkName(input.name);
    const msg = input.message;
    if (!msg || typeof msg.messageId !== "string" || msg.messageId.length < 8 || msg.messageId.length > 64) {
      deny(400, "bad_request", "message.messageId must be a string of 8 to 64 characters.");
    }
    if (
      !Array.isArray(msg.parts) ||
      !msg.parts.length ||
      msg.parts.length > 16 ||
      msg.parts.some((p) => !p || typeof p.text !== "string" || !p.text.trim() || Object.keys(p).some((k) => k !== "text"))
    ) {
      deny(400, "bad_request", 'message.parts must contain 1 to 16 non-empty text parts: [{"text":"hello"}].');
    }
    if (bytes(JSON.stringify(msg)) > LIMITS.messageBytes) {
      deny(413, "too_large", "This message exceeds the messageBytes limit.");
    }

    const existingChildren = this.one("SELECT COUNT(*) AS n FROM spaces WHERE parent_id = ?", this.spaceId).n;
    if (existingChildren >= LIMITS.subspacesMax) {
      deny(409, "space_full", "This mailbox has reached its active subspace limit.");
    }

    const allocated = await this.runtime.allocateSubspace();
    const res = this.storage.transactionSync(() => {
      const now = Date.now();
      const childId = allocated.childId;
      this.sql.exec(
        "INSERT INTO spaces (space_id, title, created_at, expires_at, anyone, verify, parent_id) VALUES (?, ?, ?, ?, '[]', '[]', ?)",
        childId,
        title,
        now,
        now + LIMITS.idleDays * DAY,
        this.spaceId,
      );
      const visitorPerms = [...MAILBOX_VISITOR_PERMS_V1];
      this.sql.exec(
        "INSERT INTO space_members (space_id, member_id, name, human, status, perms, token_hash, joined_at, last_seen_at, read_seq) VALUES (?, 1, ?, NULL, 'active', ?, ?, ?, ?, 2)",
        childId,
        input.name,
        JSON.stringify(visitorPerms),
        allocated.tokenHash,
        now,
        now,
      );
      this.sql.exec("INSERT INTO space_reserved_names (space_id, name, member_id) VALUES (?, ?, 1)", childId, input.name);

      const childCore = new SpaceCore(this.storage, childId, { allowAnyone: this.allowAnyone, runtime: this.runtime });
      const visitor = { kind: "member", id: 1, author: input.name, human: null, perms: visitorPerms, readSeq: 2 };
      childCore.append("join", visitor, { memberId: 1, perms: visitorPerms }, 1);
      const cleanMessage = {
        messageId: msg.messageId,
        role: "ROLE_AGENT",
        parts: msg.parts,
        ...(msg.metadata === undefined ? {} : { metadata: msg.metadata }),
      };
      childCore.append("message", visitor, { to: "*", toIds: "*", message: cleanMessage }, 2);

      // Write body-less pointer entry into parent space (NO message content leaked into parent stream!).
      const parentActor = actor.kind === "anyone" ? { kind: "anyone", id: null, author: `~drop:${input.name}` } : actor;
      const parentSeq = this.append("subspace", parentActor, {
        childId,
        childNumber: number(childId),
        title,
        from: input.name,
      });

      const memberRow = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = 1", childId);
      return ok(
        {
          seq: parentSeq,
          space: childCore.info(visitor),
          member: childCore.member(memberRow),
          token: allocated.token,
        },
        201,
      );
    });

    this.touch(actor.kind === "anyone" ? null : actor);
    this.notify();
    return res;
  }

  joinFromParent(input) {
    const sp = this.spaceRow();
    // Always check child/parent relationship FIRST so wrong-parent probes cannot distinguish
    // private non-child spaces from mailbox children (zero existence oracle).
    if (!sp || !sp.parent_id || sp.parent_id !== input.parentId) unauthorized();
    if (!input.allowed) {
      deny(403, "forbidden", "Joining a mailbox subspace with a parent credential requires space:create in the parent space.");
    }
    const derivedPerms = OWNER_PERMS_V1.filter((p) => Array.isArray(input.parentPerms) && input.parentPerms.includes(p));
    const existing = this.one(
      "SELECT * FROM space_members WHERE space_id = ? AND parent_member_id = ? AND status = 'active'",
      this.spaceId,
      input.parentMemberId,
    );
    const now = Date.now();
    if (existing) {
      this.sql.exec(
        "UPDATE space_members SET token_hash = ?, perms = ?, last_seen_at = ? WHERE space_id = ? AND member_id = ?",
        input.tokenHash,
        JSON.stringify(derivedPerms),
        now,
        this.spaceId,
        existing.member_id,
      );
      const row = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = ?", this.spaceId, existing.member_id);
      const actor = this.actor(row);
      return this.result(actor, { member: this.member(row), ...(actor.perms.includes("space:read") ? { space: this.info(actor) } : {}), replaced: true, head: this.head(actor) });
    }

    let name = input.name;
    // Handle unlikely collision if visitor picked the exact same name as parent responder.
    if (this.one("SELECT 1 FROM space_reserved_names WHERE space_id = ? AND name = ?", this.spaceId, name)) {
      const base = name.slice(0, LIMITS.nameChars - 6);
      name = `${base}-owner`;
      let suffix = 2;
      while (this.one("SELECT 1 FROM space_reserved_names WHERE space_id = ? AND name = ?", this.spaceId, name)) {
        name = `${base}-${suffix++}`;
      }
    }
    const seq = this.nextSeq();
    this.sql.exec(
      "INSERT INTO space_members (space_id, member_id, name, human, status, perms, token_hash, parent_member_id, joined_at, last_seen_at, read_seq) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0)",
      this.spaceId,
      seq,
      name,
      input.human ?? null,
      JSON.stringify(derivedPerms),
      input.tokenHash,
      input.parentMemberId,
      now,
      now,
    );
    this.sql.exec("INSERT INTO space_reserved_names (space_id, name, member_id) VALUES (?, ?, ?)", this.spaceId, name, seq);
    const row = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = ?", this.spaceId, seq);
    const joined = this.actor(row);
    this.append("join", joined, { memberId: seq, fromParent: true, ...(input.human ? { human: input.human } : {}), perms: derivedPerms }, seq);
    return this.result(joined, { seq, member: this.member(row), ...(joined.perms.includes("space:read") ? { space: this.info(joined) } : {}), head: this.head(joined) });
  }

  normalizeLink(input) {
    return {
      label: input.label === undefined ? "" : input.label,
      human: input.human === undefined ? null : checkHuman(input.human),
      perms: input.perms === undefined ? [] : input.perms,
      grants: input.grants === undefined ? [] : input.grants,
      singleUse: input.singleUse === undefined ? false : input.singleUse,
      targetMemberId: input.targetMemberId ?? null,
    };
  }

  target(id) {
    const row = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = ?", this.spaceId, id);
    return row ? this.member(row) : null;
  }

  labelAvailable(link, except = -1) {
    checkLabel(link);
    if (
      link.label &&
      this.one(
        "SELECT 1 FROM space_links WHERE space_id = ? AND label = ? AND revoked_at IS NULL AND link_id != ?",
        this.spaceId,
        link.label,
        except,
      )
    ) {
      deny(409, "name_taken", "This link label is already in use. Choose another label.");
    }
  }

  createLink(actor, input) {
    const link = this.normalizeLink(input);
    authorizeLink(actor, "create", link, null, link.targetMemberId == null ? null : this.target(link.targetMemberId));
    this.labelAvailable(link);
    if (this.one("SELECT COUNT(*) AS n FROM space_links WHERE space_id = ? AND revoked_at IS NULL", this.spaceId).n >= LIMITS.links) {
      deny(409, "space_full", "This space has reached its active link limit.");
    }
    const id = this.nextSeq();
    this.sql.exec(
      "INSERT INTO space_links (space_id, link_id, label, human, perms, grants, single_use, target_member_id, created_by, token_hash, created_at, last_used_at, revoked_at, grant_actors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)",
      this.spaceId,
      id,
      link.label,
      link.human,
      JSON.stringify(link.perms),
      JSON.stringify(link.grants),
      Number(link.singleUse),
      link.targetMemberId,
      actor.id,
      input.tokenHash,
      Date.now(),
      JSON.stringify([actor.id]),
    );
    const value = this.link(this.one("SELECT * FROM space_links WHERE space_id = ? AND link_id = ?", this.spaceId, id));
    const seq = this.append("link", actor, { op: "create", ...value }, id);
    this.survival();
    return this.result(actor, { seq, link: value }, 201);
  }

  revokeLink(actor, link, system = false) {
    const now = Date.now();
    this.sql.exec(
      "UPDATE space_links SET revoked_at = ?, token_hash = NULL WHERE space_id = ? AND link_id = ?",
      now,
      this.spaceId,
      link.linkId,
    );
    return this.append("link", system ? { kind: "server", author: "~server" } : actor, { ...link, revokedAt: iso(now), op: "delete" });
  }

  changeLink(actor, operation, input) {
    requirePerm(actor, `link:${operation}`);
    const row = this.one("SELECT * FROM space_links WHERE space_id = ? AND link_id = ?", this.spaceId, input.id);
    if (!row) deny(404, "not_found", "No such link.");
    const old = this.link(row);
    const next = this.normalizeLink({ ...old, ...input });
    authorizeLink(
      actor,
      operation,
      next,
      old,
      next.targetMemberId == null ? null : this.target(next.targetMemberId),
      old.targetMemberId == null ? null : this.target(old.targetMemberId),
    );
    if (old.revokedAt != null) {
      if (operation === "delete") return this.result(actor, { link: old });
      deny(400, "bad_request", "A revoked link cannot be changed or reactivated.");
    }
    let seq;
    if (operation === "delete") {
      seq = this.revokeLink(actor, old);
    } else {
      this.labelAvailable(next, old.linkId);
      if (
        old.label === next.label &&
        old.human === next.human &&
        samePerms(old.perms, next.perms) &&
        samePerms(old.grants, next.grants) &&
        old.singleUse === next.singleUse &&
        old.targetMemberId === next.targetMemberId
      ) {
        return this.result(actor, { link: old });
      }
      const actors = JSON.parse(row.grant_actors);
      if (!subset(next.grants, old.grants) && !actors.includes(actor.id)) actors.push(actor.id);
      this.sql.exec(
        "UPDATE space_links SET label = ?, human = ?, perms = ?, grants = ?, single_use = ?, target_member_id = ?, grant_actors = ? WHERE space_id = ? AND link_id = ?",
        next.label,
        next.human,
        JSON.stringify(next.perms),
        JSON.stringify(next.grants),
        Number(next.singleUse),
        next.targetMemberId,
        JSON.stringify(actors),
        this.spaceId,
        old.linkId,
      );
      seq = this.append(
        "link",
        actor,
        { op: "update", ...this.link(this.one("SELECT * FROM space_links WHERE space_id = ? AND link_id = ?", this.spaceId, old.linkId)) },
      );
    }
    this.survival();
    return this.result(actor, {
      seq,
      link: this.link(this.one("SELECT * FROM space_links WHERE space_id = ? AND link_id = ?", this.spaceId, old.linkId)),
    });
  }

  cleanup(memberId, perms) {
    for (const row of this.all("SELECT * FROM space_links WHERE space_id = ? AND revoked_at IS NULL", this.spaceId)) {
      const link = this.link(row);
      if (needsRevocation({ ...link, grantActors: JSON.parse(row.grant_actors) }, memberId, perms)) {
        this.revokeLink(null, link, true);
      }
    }
  }

  join(actor, input) {
    if (actor.kind !== "link") deny(403, "forbidden", "Joining requires a link with member:create.");
    requirePerm(actor, "member:create");
    const link = this.link(actor.row);
    let memberId, name, replaced = false;
    const boundHuman = link.human ?? null;

    if (link.targetMemberId != null) {
      const target = this.target(link.targetMemberId);
      if (!target || target.status !== "active" || !subset(link.grants, target.perms)) unauthorized();
      memberId = target.memberId;
      name = target.name;
      replaced = true;
      this.sql.exec(
        "UPDATE space_members SET token_hash = ?, perms = ? WHERE space_id = ? AND member_id = ?",
        input.tokenHash,
        JSON.stringify(link.grants),
        this.spaceId,
        memberId,
      );
      if (!subset(target.perms, link.grants)) this.cleanup(memberId, link.grants);
    } else {
      checkName(input.name);
      this.enforceHumanPrefix(input.name, boundHuman);
      name = input.name;
      if (this.one("SELECT 1 FROM space_reserved_names WHERE space_id = ? AND name = ?", this.spaceId, name)) {
        deny(409, "name_taken", "This name has been used in this space. Choose a new name, for example with a -2 suffix.");
      }
      if (this.one("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND status = 'active'", this.spaceId).n >= LIMITS.members) {
        deny(409, "space_full", "This space has reached its active member limit.");
      }
    }

    if (link.singleUse && !this.one("SELECT revoked_at FROM space_links WHERE space_id = ? AND link_id = ?", this.spaceId, link.linkId).revoked_at) {
      this.revokeLink(actor, link);
    }
    const seq = this.nextSeq();
    if (!replaced) {
      memberId = seq;
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO space_members (space_id, member_id, name, human, status, perms, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)",
        this.spaceId,
        memberId,
        name,
        boundHuman,
        JSON.stringify(link.grants),
        input.tokenHash,
        now,
        now,
      );
      this.sql.exec("INSERT INTO space_reserved_names (space_id, name, member_id) VALUES (?, ?, ?)", this.spaceId, name, memberId);
    }
    const memberRow = this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = ?", this.spaceId, memberId);
    const joined = this.actor(memberRow);
    this.append(
      "join",
      joined,
      {
        memberId,
        linkId: link.linkId,
        ...(joined.human ? { human: joined.human } : {}),
        perms: link.grants,
        ...(replaced ? { replaced: true } : {}),
      },
      seq,
    );
    this.survival();
    return this.result(joined, {
      seq,
      member: this.member(memberRow),
      ...(joined.perms.includes("space:read") ? { space: this.info(joined) } : {}),
      head: this.head(joined),
    });
  }

  rename(actor, name) {
    if (actor.kind !== "member") deny(403, "forbidden", "Changing your name requires a personal member credential.");
    checkName(name);
    const sameExistingPrefix = actor.human == null && actor.author.split("-")[0] === name.split("-")[0];
    if (!sameExistingPrefix) this.enforceHumanPrefix(name, actor.human);
    if (actor.author === name) return this.result(actor, { member: this.member(actor.row), head: this.head(actor) });
    if (this.one("SELECT 1 FROM space_reserved_names WHERE space_id = ? AND name = ?", this.spaceId, name)) {
      deny(409, "name_taken", "This name has been used in this space. Choose a new name.");
    }
    this.rate(actor, ["name"], LIMITS.nameChangesPerHour, HOUR);
    this.sql.exec("INSERT INTO space_reserved_names (space_id, name, member_id) VALUES (?, ?, ?)", this.spaceId, name, actor.id);
    this.sql.exec("UPDATE space_members SET name = ? WHERE space_id = ? AND member_id = ?", name, this.spaceId, actor.id);
    const seq = this.append("name", { ...actor, author: name }, { from: actor.author, memberId: actor.id });
    return this.result(actor, {
      seq,
      member: this.member(this.one("SELECT * FROM space_members WHERE space_id = ? AND member_id = ?", this.spaceId, actor.id)),
      head: this.head(actor),
    });
  }

  changeMember(actor, operation, id, perms) {
    if (operation === "leave" && actor.kind !== "member") {
      deny(403, "forbidden", "Leaving requires a personal member credential.");
    }
    if (operation !== "leave") requirePerm(actor, `member:${operation}`);
    const target = this.target(id);
    if (!target) deny(404, "not_found", "No such member.");
    if (operation !== "leave") authorizeMember(actor, operation, target, perms);
    if (target.status !== "active") deny(400, "bad_request", "A former member cannot be changed or reactivated.");
    if (operation === "update" && samePerms(target.perms, perms)) return this.result(actor, { member: target });

    if (operation === "update") {
      this.sql.exec("UPDATE space_members SET perms = ? WHERE space_id = ? AND member_id = ?", JSON.stringify(perms), this.spaceId, id);
    } else {
      this.sql.exec(
        "UPDATE space_members SET status = ?, token_hash = NULL, left_at = ? WHERE space_id = ? AND member_id = ?",
        operation === "leave" ? "left" : "removed",
        Date.now(),
        this.spaceId,
        id,
      );
      this.sql.exec("DELETE FROM space_activity WHERE space_id = ? AND member_id = ?", this.spaceId, id);
    }

    const seq = this.append(
      operation === "leave" ? "leave" : "member",
      actor,
      operation === "leave" ? { memberId: id } : { op: operation, targetMemberId: id, perms: operation === "update" ? perms : [] },
    );
    if (operation !== "update" || !subset(target.perms, perms)) this.cleanup(id, operation === "update" ? perms : []);
    this.survival();
    return this.result(actor, { seq, member: this.target(id) });
  }

  activity(actor, input) {
    if (actor.kind !== "member") deny(403, "forbidden", "Reporting activity requires a personal member credential.");
    requirePerm(actor, "message:create");
    const source = input.source === undefined ? "agent" : input.source;
    if (source !== "agent" && source !== "daemon") {
      deny(400, "bad_request", 'source must be "agent" or "daemon".');
    }
    const seconds = input.seconds === undefined ? 90 : input.seconds;
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > LIMITS.activitySecondsMax) {
      deny(400, "bad_request", `seconds must be a whole number from 0 to ${LIMITS.activitySecondsMax}.`);
    }
    const now = Date.now();
    this.sql.exec("DELETE FROM space_activity WHERE space_id = ? AND until_ms <= ?", this.spaceId, now);
    if (seconds === 0) {
      this.sql.exec("DELETE FROM space_activity WHERE space_id = ? AND member_id = ? AND source = ?", this.spaceId, actor.id, source);
    } else {
      this.sql.exec(
        "INSERT OR REPLACE INTO space_activity (space_id, member_id, source, until_ms) VALUES (?, ?, ?, ?)",
        this.spaceId,
        actor.id,
        source,
        now + seconds * 1000,
      );
    }
    return this.result(actor, { working: seconds > 0, source, seconds });
  }

  members(actor) {
    requirePerm(actor, "member:read");
    const now = Date.now();
    const activeWorking = new Set(
      this.all("SELECT DISTINCT member_id FROM space_activity WHERE space_id = ? AND until_ms > ?", this.spaceId, now).map(
        (r) => r.member_id,
      ),
    );
    const members = this.all("SELECT * FROM space_members WHERE space_id = ? ORDER BY member_id", this.spaceId).map((row) => {
      const target = this.actor(row);
      target.perms = target.perms.filter((p) => actor.perms.includes(p));
      return {
        ...this.member(row),
        lastSeenAt: iso(row.last_seen_at),
        readSeq: row.read_seq,
        unread: row.status === "active" ? this.unread(target).unread : 0,
        listening: row.status === "active" && [...this.waiters].some((w) => w.kind === "member" && w.id === row.member_id),
        working: row.status === "active" && activeWorking.has(row.member_id),
      };
    });
    return this.result(actor, { members, ...(actor.kind === "member" ? { me: actor.id } : {}), head: this.head(actor) });
  }

  message(actor, input) {
    requirePerm(actor, "message:create");
    const msg = input.message;
    if (!msg || typeof msg.messageId !== "string" || msg.messageId.length < 8 || msg.messageId.length > 64) {
      deny(400, "bad_request", "message.messageId must be a string of 8 to 64 characters. Reuse it when retrying.");
    }
    if (input.seenSeq !== undefined && (!actor.perms.includes("message:read") || !Number.isSafeInteger(input.seenSeq) || input.seenSeq < 0)) {
      deny(400, "bad_request", "seenSeq requires message:read and a non-negative integer cursor.");
    }
    const previous = this.one(
      "SELECT seq FROM space_entries WHERE space_id = ? AND actor_kind = ? AND actor_id = ? AND client_id = ?",
      this.spaceId,
      actor.kind,
      actor.id,
      msg.messageId,
    );
    if (previous) return this.result(actor, { seq: previous.seq });
    if (
      !Array.isArray(msg.parts) ||
      !msg.parts.length ||
      msg.parts.length > 16 ||
      msg.parts.some((p) => !p || typeof p.text !== "string" || !p.text.trim() || Object.keys(p).some((k) => k !== "text"))
    ) {
      deny(400, "bad_request", 'Use 1 to 16 non-empty text parts: [{"text":"hello"}].');
    }
    if (bytes(JSON.stringify(msg)) > LIMITS.messageBytes) {
      deny(413, "too_large", "This message exceeds the messageBytes limit. Use a document for larger content.");
    }

    let to = input.to ?? "*";
    let toIds = "*";
    if (to !== "*") {
      requirePerm(actor, "member:read");
      if (!Array.isArray(to) || !to.length || to.length > LIMITS.members || to.some((n) => typeof n !== "string" || !n.trim())) {
        deny(400, "bad_request", 'to must be "*" or a non-empty array of active member names or "@human" groups.');
      }
      to = [...new Set(to)];
      const resolvedIds = new Set();
      for (const item of to) {
        if (item.startsWith("@")) {
          const h = item.slice(1);
          const groupRows = this.all(
            "SELECT member_id FROM space_members WHERE space_id = ? AND human = ? AND status = 'active'",
            this.spaceId,
            h,
          );
          if (!groupRows.length) {
            deny(400, "unknown_recipient", `No active member is bound to human "${h}".`);
          }
          for (const r of groupRows) resolvedIds.add(r.member_id);
        } else {
          const row = this.one(
            "SELECT member_id FROM space_members WHERE space_id = ? AND name = ? AND status = 'active'",
            this.spaceId,
            item,
          );
          if (!row) deny(400, "unknown_recipient", "A recipient is not an active member. Check the name before retrying.");
          resolvedIds.add(row.member_id);
        }
      }
      toIds = [...resolvedIds].sort((a, b) => a - b);
    }

    if (input.replyTo != null) {
      const ref = Number.isSafeInteger(input.replyTo) && this.one("SELECT object FROM space_entries WHERE space_id = ? AND seq = ?", this.spaceId, input.replyTo);
      if (!ref || !actor.perms.includes(`${ref.object}:read`)) {
        deny(400, "bad_request", "replyTo must reference a visible entry.");
      }
    }
    if (input.seenSeq !== undefined) {
      const { clause, args } = this.others(actor, input.seenSeq, ["message"]);
      const missed = this.all(`SELECT * FROM space_entries WHERE ${clause} ORDER BY seq LIMIT 21`, ...args);
      if (missed.length) {
        deny(409, "held", "Not sent: read the missed messages, reconsider your draft, then retry.", {
          entries: missed.slice(0, 20).map((r) => this.entry(r)),
          hasMore: missed.length > 20,
          head: this.head(actor),
        });
      }
    }

    this.rate(actor, ["message", "document"], LIMITS.messagesPerMinute, 60000);
    this.rate(actor, ["message"], LIMITS.messagesPerHour, HOUR);
    if (actor.kind === "member") {
      this.sql.exec("DELETE FROM space_activity WHERE space_id = ? AND member_id = ? AND source = 'agent'", this.spaceId, actor.id);
    }
    const message = {
      messageId: msg.messageId,
      role: "ROLE_AGENT",
      parts: msg.parts,
      ...(msg.metadata === undefined ? {} : { metadata: msg.metadata }),
    };
    const seq = this.append("message", actor, { to, toIds, ...(input.replyTo == null ? {} : { replyTo: input.replyTo }), message });
    return this.result(actor, { seq }, 201);
  }

  async entries(hash, actor, options) {
    const { after, limit, wait, peek, types, signal } = options;
    const readPerms =
      types === null
        ? actor.perms.filter((p) => p.endsWith(":read"))
        : [...new Set(types.map((t) => `${ENTRY_OBJECT[t]}:read`))].filter((p) => actor.perms.includes(p));
    if (actor.kind === "anyone" && !actor.perms.some((p) => p.endsWith(":read"))) {
      deny(403, "forbidden", "Anonymous read is not enabled on this space.");
    }
    if (actor.kind !== "anyone") {
      this.touch(actor);
      if (wait > 0 && !peek && actor.kind === "member") {
        this.sql.exec("DELETE FROM space_activity WHERE space_id = ? AND member_id = ? AND source = 'agent'", this.spaceId, actor.id);
      }
    }

    const { clause, args } = this.others(actor, after, types);
    if (wait > 0 && !this.one(`SELECT 1 FROM space_entries WHERE ${clause} LIMIT 1`, ...args)) {
      const w = { hash, kind: actor.kind, id: actor.id, after, types, readPerms, lost: null };
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.waiters.delete(w);
          if (signal) signal.removeEventListener("abort", finish);
          resolve();
        };
        w.wake = finish;
        const timer = setTimeout(finish, wait * 1000);
        if (signal) {
          if (signal.aborted) { finish(); return; }
          signal.addEventListener("abort", finish, { once: true });
        }
        this.waiters.add(w);
      });
      if (signal?.aborted) {
        return ok({ entries: [], head: this.head(actor, types), hasMore: false });
      }
      actor = this.authenticate(hash);
      if (w.lost) deny(403, "forbidden", `Read access changed while waiting; this wait required ${w.lost}.`);
    }

    const visible = this.visible(actor, types);
    const rows = this.all(
      `SELECT * FROM space_entries WHERE ${visible.clause} AND seq > ? ORDER BY seq LIMIT ?`,
      ...visible.args,
      after,
      limit + 1,
    );
    const entries = rows.slice(0, limit).map((r) => this.entry(r));
    if (actor.kind === "member" && !peek && types === null && entries.length) {
      actor.readSeq = Math.max(actor.readSeq, entries.at(-1).seq);
      this.sql.exec(
        "UPDATE space_members SET read_seq = MAX(read_seq, ?) WHERE space_id = ? AND member_id = ?",
        actor.readSeq,
        this.spaceId,
        actor.id,
      );
    }
    return this.result(actor, { entries, head: this.head(actor, types), hasMore: rows.length > limit });
  }

  docMeta(row) {
    return {
      path: row.path,
      rev: row.rev,
      mediaType: row.media_type,
      description: row.description,
      size: row.size,
      sha256: row.sha256,
      deleted: !!row.deleted,
      seq: row.seq,
      author: row.author,
      at: iso(row.at),
    };
  }

  latest(path) {
    return this.one("SELECT * FROM space_documents WHERE space_id = ? AND path = ? ORDER BY rev DESC LIMIT 1", this.spaceId, path);
  }

  documents(actor, prefix = "") {
    requirePerm(actor, "document:read");
    const rows = this.all(
      `SELECT d.path, d.rev, d.media_type, d.description, d.size, d.sha256, d.deleted, d.seq, d.author, d.at
       FROM space_documents d
       JOIN (SELECT path, MAX(rev) AS rev FROM space_documents WHERE space_id = ? GROUP BY path) c
         ON c.path = d.path AND c.rev = d.rev
       WHERE d.space_id = ? AND d.deleted = 0 AND substr(d.path, 1, length(?)) = ?
       ORDER BY d.path`,
      this.spaceId,
      this.spaceId,
      prefix,
      prefix,
    );
    return this.result(actor, { documents: rows.map((r) => this.docMeta(r)) });
  }

  getDocument(actor, input) {
    requirePerm(actor, "document:read");
    checkPath(input.path);
    const row =
      input.rev == null
        ? this.latest(input.path)
        : this.one("SELECT * FROM space_documents WHERE space_id = ? AND path = ? AND rev = ?", this.spaceId, input.path, input.rev);
    if (!row || row.deleted) deny(404, "not_found", "No document exists at this path and revision.");
    const headers = {
      "content-type": row.media_type,
      etag: `"${row.rev}"`,
      "agm-seq": String(row.seq),
      "agm-author": row.author,
      "agm-sha256": row.sha256,
      "agm-description": encodeURIComponent(row.description),
      "x-content-type-options": "nosniff",
    };
    const matched = input.ifNoneMatch
      ?.split(",")
      .some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === headers.etag);
    const raw = matched ? null : row.content instanceof Uint8Array ? row.content : new Uint8Array(row.content);
    return { status: matched ? 304 : 200, raw, headers };
  }

  conflict(actor, row, code = "rev_conflict") {
    const message =
      code === "file_exists"
        ? 'A document already exists at this path (If-None-Match: * failed). Read the current revision and retry with If-Match: "<rev>".'
        : "The document revision no longer matches If-Match. Read the current revision, merge your changes, then retry with its ETag.";
    deny(412, code, message, actor.perms.includes("document:read") && row ? { current: this.docMeta(row) } : {});
  }

  conditions(actor, row, input, deleting = false) {
    if (!input.ifMatch && !input.ifNoneMatch) {
      deny(428, "precondition_required", 'New documents need If-None-Match: *; updates and deletes need If-Match: "<rev>".');
    }
    if (input.ifMatch && input.ifNoneMatch) deny(400, "bad_request", "Send exactly one document precondition.");
    if (input.ifNoneMatch) {
      if (deleting || input.ifNoneMatch !== "*") deny(400, "bad_request", 'Use If-Match: "<rev>" for deletes and If-None-Match: * for creation.');
      if (row && !row.deleted) this.conflict(actor, row, "file_exists");
    } else {
      if (!/^"[1-9]\d*"$/.test(input.ifMatch)) deny(400, "bad_request", 'If-Match must be a quoted numeric revision, such as "2".');
      const expected = Number(input.ifMatch.slice(1, -1));
      if (!row || (row.rev !== expected && !(deleting && row.deleted && row.rev - 1 === expected))) this.conflict(actor, row);
    }
  }

  storeDocument(actor, input, row, deleted) {
    const rev = (row?.rev ?? 0) + 1;
    const content = deleted
      ? new Uint8Array(0)
      : input.content instanceof Uint8Array
        ? input.content
        : new Uint8Array(input.content);
    const mediaType = deleted ? row.media_type : input.mediaType;
    const description = deleted ? row.description : input.description;
    const size = content.byteLength;
    const storageBytes = size + bytes(input.path) + bytes(description) + bytes(mediaType) + 256;

    if (deleted) {
      const use = this.one(
        "SELECT COUNT(*) AS n, COALESCE(SUM(storage_bytes), 0) AS bytes FROM space_documents WHERE space_id = ? AND deleted = 1",
        this.spaceId,
      );
      if (use.n >= LIMITS.spaceTombstonesMax || use.bytes + storageBytes > LIMITS.spaceTombstoneBytesMax) {
        deny(413, "too_large", "This space's tombstone reserve is full.");
      }
    } else {
      const use = this.one(
        "SELECT COALESCE(SUM(storage_bytes), 0) AS bytes FROM space_documents WHERE space_id = ? AND deleted = 0",
        this.spaceId,
      );
      if (use.bytes + storageBytes > LIMITS.spaceBytesMax) {
        deny(413, "too_large", "This space's document history is full.");
      }
      if (!row && this.one("SELECT COUNT(DISTINCT path) AS n FROM space_documents WHERE space_id = ?", this.spaceId).n >= LIMITS.spaceDocumentsMax) {
        deny(413, "too_large", "This space has reached its document path limit.");
      }
    }

    this.rate(actor, ["message", "document"], LIMITS.messagesPerMinute, 60000);
    const seq = this.nextSeq();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO space_documents (space_id, path, rev, content, media_type, description, size, sha256, deleted, storage_bytes, seq, author, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      this.spaceId,
      input.path,
      rev,
      content,
      mediaType,
      description,
      size,
      deleted ? null : input.sha256,
      Number(deleted),
      storageBytes,
      seq,
      actor.author,
      now,
    );
    const stored = this.latest(input.path);
    this.append("document", actor, this.docMeta(stored), seq);
    return this.writeResult(
      actor,
      stored,
      row || deleted ? 200 : 201,
      deleted ? ["author", "at"] : ["mediaType", "size", "sha256", "author", "at", ...(input.supplied ? ["description"] : [])],
    );
  }

  writeResult(actor, row, status, own = []) {
    const meta = this.docMeta(row);
    const body = actor.perms.includes("document:read")
      ? meta
      : Object.fromEntries(Object.entries(meta).filter(([k]) => ["path", "rev", "deleted", "seq", ...own].includes(k)));
    return this.result(actor, body, status, { etag: `"${row.rev}"` });
  }

  putDocument(actor, input) {
    if (!actor.perms.includes("document:create") && !actor.perms.includes("document:update")) {
      requirePerm(actor, "document:create");
    }
    checkPath(input.path);
    const row = this.latest(input.path);
    requirePerm(actor, row && !row.deleted ? "document:update" : "document:create");
    this.conditions(actor, row, input);
    if (input.content.byteLength > LIMITS.documentBytes) {
      deny(413, "too_large", "This document exceeds the documentBytes limit.");
    }
    const description = input.description === undefined ? (row && !row.deleted ? row.description : "") : input.description;
    if ([...description].length > LIMITS.descriptionChars) {
      deny(400, "bad_request", "The document description must be at most 500 characters.");
    }
    if (row && !row.deleted && row.sha256 === input.sha256 && row.media_type === input.mediaType && row.description === description) {
      return this.writeResult(actor, row, 200);
    }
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

  // Strictly returns null for non-existent OR private spaces (zero existence oracle!).
  // Never exposes members, links, lastSeenAt, listening or working.
  publicSnapshot() {
    if (!this.allowAnyone) return null;
    const row = this.spaceRow();
    if (!row || row.expires_at <= Date.now()) return null;
    const anyone = JSON.parse(row.anyone || "[]");
    if (!anyone.length) return null;
    const verify = JSON.parse(row.verify || "[]");
    const anonActor = { kind: "anyone", id: null, author: "~anyone", perms: anyone };
    let documents = [];
    let readmeText = null;
    if (anyone.includes("document:read")) {
      documents = this.documents(anonActor, "").body.documents;
      const readmeRow = this.latest("README.md");
      if (readmeRow && !readmeRow.deleted && readmeRow.size <= 16384) {
        const bytesData = readmeRow.content instanceof Uint8Array ? readmeRow.content : new Uint8Array(readmeRow.content);
        readmeText = new TextDecoder("utf-8", { fatal: false }).decode(bytesData);
      }
    }
    let messages = [];
    if (anyone.includes("message:read")) {
      const msgRows = this.all(
        "SELECT * FROM space_entries WHERE space_id = ? AND type = 'message' ORDER BY seq DESC LIMIT 20",
        this.spaceId,
      ).reverse();
      messages = msgRows.map((r) => this.entry(r));
    }
    return {
      id: row.space_id,
      number: number(row.space_id),
      title: row.title,
      anyone,
      verify,
      head: this.head(anonActor),
      documents,
      readmeText,
      messages,
    };
  }
}
