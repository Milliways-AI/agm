// Personal zero-account cloud room list ("Room Browser" sync box).
// One SQLite-backed Durable Object per personal box: holds the user's synced room list,
// host ownership tokens (never shared with guests), sidebar hide tombstones, browser sessions,
// and short-lived single-use claim tickets so clicking "Room browser" in any browser syncs seamlessly.
import { DurableObject } from "cloudflare:workers";

const DAY = 24 * 60 * 60 * 1000;
const BOX_IDLE_DAYS = 180;
const MAX_ROOMS_PER_BOX = 200;
const MAX_HIDDEN_TOMBSTONES = 500;
const MAX_ACTIVE_CLAIMS = 30;
const MAX_SESSIONS = 100;
const DEFAULT_CLAIM_TTL_MS = 10 * 60 * 1000;
const MAX_MEMBER_TOKENS_PER_ROOM = 20;
const NUMBER_RE = /^\d{3}-\d{3}-\d{3}$/;
const PWD_RE = /^[A-Za-z0-9_-]{20,64}$/;
const HOST_TOKEN_RE = /^agm_h_\d{9}_[A-Za-z0-9_-]{20,}$/;
const MEMBER_TOKEN_RE = /^agm_m_\d{9}_[A-Za-z0-9_-]{20,}$/;
const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

function parseMemberTokens(raw, key) {
  if (!raw) return [];
  let list;
  try {
    list = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const prefix = `agm_m_${key}_`;
  const byName = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    const token = String(item.token || "").trim();
    if (!MEMBER_NAME_RE.test(name) || !MEMBER_TOKEN_RE.test(token) || !token.startsWith(prefix)) continue;
    byName.set(name, { name, token });
    if (byName.size >= MAX_MEMBER_TOKENS_PER_ROOM) break;
  }
  return [...byName.values()];
}

function mergeMemberTokens(existingRaw, incomingList, removeNames, key) {
  const byName = new Map();
  for (const item of parseMemberTokens(existingRaw, key)) byName.set(item.name, item);
  if (Array.isArray(removeNames)) {
    for (const n of removeNames) byName.delete(String(n || "").trim());
  }
  if (Array.isArray(incomingList)) {
    for (const item of parseMemberTokens(incomingList, key)) {
      if (byName.size >= MAX_MEMBER_TOKENS_PER_ROOM && !byName.has(item.name)) break;
      byName.set(item.name, item);
    }
  }
  const merged = [...byName.values()];
  return merged.length ? JSON.stringify(merged) : null;
}

const ok = (body, status = 200) => ({ status, body });
const fail = (status, code, message) => ({ status, body: { error: { code, message } } });

export class RoomBox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarmSetAt = 0;
    this.exists = this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='box_meta'").toArray().length > 0;
    if (this.exists) this.migrate();
  }

  migrate() {
    const cols = this.sql.exec("PRAGMA table_info(box_rooms)").toArray().map((c) => c.name);
    if (!cols.includes("member_tokens")) {
      this.sql.exec("ALTER TABLE box_rooms ADD COLUMN member_tokens TEXT");
    }
    if (!cols.includes("pwd_updated_at")) {
      this.sql.exec("ALTER TABLE box_rooms ADD COLUMN pwd_updated_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes("title_updated_at")) {
      this.sql.exec("ALTER TABLE box_rooms ADD COLUMN title_updated_at INTEGER NOT NULL DEFAULT 0");
    }
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  touch() {
    const now = Date.now();
    if (now - this.alarmSetAt < DAY) return;
    this.alarmSetAt = now;
    this.sql.exec("UPDATE box_meta SET active_at = ? WHERE id = 1", now);
    this.ctx.waitUntil(this.ctx.storage.setAlarm(now + BOX_IDLE_DAYS * DAY));
  }

  async alarm() {
    if (!this.exists) return;
    const meta = this.one("SELECT active_at FROM box_meta WHERE id = 1");
    const due = (meta?.active_at || 0) + BOX_IDLE_DAYS * DAY;
    if (Date.now() >= due) {
      await this.ctx.storage.deleteAll();
      this.exists = false;
    } else {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 60_000, due));
    }
  }

  auth(tokenHash) {
    if (!this.exists || !tokenHash) return false;
    const session = this.one("SELECT token_hash FROM box_sessions WHERE token_hash = ?", tokenHash);
    if (!session) return false;
    this.sql.exec("UPDATE box_sessions SET last_used_at = ? WHERE token_hash = ?", Date.now(), tokenHash);
    this.touch();
    return true;
  }

  snapshot() {
    const meta = this.one("SELECT box_id, version, updated_at FROM box_meta WHERE id = 1");
    const activeRows = this.sql
      .exec("SELECT room_key, number, pwd, title, host_token, member_tokens, ended, sort_order, updated_at, pwd_updated_at, title_updated_at FROM box_rooms WHERE hidden = 0 ORDER BY sort_order ASC, updated_at DESC")
      .toArray();
    const hiddenRows = this.sql
      .exec("SELECT room_key FROM box_rooms WHERE hidden = 1")
      .toArray();
    return {
      boxId: meta.box_id,
      version: meta.version,
      rooms: activeRows.map((r) => {
        const memberTokens = parseMemberTokens(r.member_tokens, r.room_key);
        return {
          key: r.room_key,
          number: r.number,
          pwd: r.pwd,
          path: `/${r.number}?pwd=${r.pwd}`,
          title: r.title || `Room ${r.number}`,
          ...(r.host_token ? { hostToken: r.host_token } : {}),
          ...(memberTokens.length ? { memberTokens } : {}),
          ...(r.ended ? { ended: true } : {}),
          updatedAt: r.updated_at,
          ...(r.pwd_updated_at ? { pwdUpdatedAt: r.pwd_updated_at } : {}),
          ...(r.title_updated_at ? { titleUpdatedAt: r.title_updated_at } : {}),
        };
      }),
      hiddenKeys: hiddenRows.map((r) => r.room_key),
    };
  }

  create({ boxId, tokenHash, label = "cli" }) {
    if (this.exists) return fail(409, "conflict", "Sync box already exists.");
    const now = Date.now();
    this.sql.exec(`
      CREATE TABLE box_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        box_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        active_at INTEGER NOT NULL
      );
      CREATE TABLE box_sessions (
        token_hash TEXT PRIMARY KEY,
        label TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
      CREATE TABLE box_rooms (
        room_key TEXT PRIMARY KEY,
        number TEXT NOT NULL,
        pwd TEXT NOT NULL,
        title TEXT,
        host_token TEXT,
        member_tokens TEXT,
        ended INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 1000,
        updated_at INTEGER NOT NULL,
        pwd_updated_at INTEGER NOT NULL DEFAULT 0,
        title_updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE box_claims (
        code_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      );
    `);
    this.sql.exec("INSERT INTO box_meta (id, box_id, version, created_at, updated_at, active_at) VALUES (1, ?, 1, ?, ?, ?)", boxId, now, now, now);
    this.sql.exec("INSERT INTO box_sessions (token_hash, label, created_at, last_used_at) VALUES (?, ?, ?, ?)", tokenHash, label, now, now);
    this.exists = true;
    this.alarmSetAt = now;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(now + BOX_IDLE_DAYS * DAY));
    return ok(this.snapshot(), 201);
  }

  getRooms(tokenHash) {
    if (!this.auth(tokenHash)) return fail(401, "unauthorized", "Invalid sync box credential.");
    return ok(this.snapshot());
  }

  mergeRooms(tokenHash, { rooms = [], focusKey = null, unhideKeys = [] } = {}) {
    if (!this.auth(tokenHash)) return fail(401, "unauthorized", "Invalid sync box credential.");
    if (!Array.isArray(rooms)) return fail(400, "bad_request", "rooms must be an array.");
    const unhide = new Set(Array.isArray(unhideKeys) ? unhideKeys.map((k) => String(k || "").replace(/-/g, "")) : []);
    const focusNorm = focusKey ? String(focusKey).replace(/-/g, "") : null;
    if (focusNorm) unhide.add(focusNorm);
    const now = Date.now();

    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < Math.min(rooms.length, MAX_ROOMS_PER_BOX); i++) {
        const item = rooms[i];
        if (!item || typeof item !== "object") continue;
        const number = String(item.number || "").trim();
        const pwd = String(item.pwd || "").trim();
        if (!NUMBER_RE.test(number) || !PWD_RE.test(pwd)) continue;
        const key = number.replace(/-/g, "");
        const title = typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 200) : null;
        const hostToken = typeof item.hostToken === "string" && HOST_TOKEN_RE.test(item.hostToken) && item.hostToken.startsWith(`agm_h_${key}_`)
          ? item.hostToken
          : null;
        const ended = item.ended ? 1 : 0;

        const existing = this.one("SELECT room_key, pwd, title, host_token, member_tokens, ended, hidden, sort_order, pwd_updated_at, title_updated_at FROM box_rooms WHERE room_key = ?", key);
        if (existing) {
          // Respect user's explicit hide tombstone unless explicitly unhidden (e.g. re-joined/re-opened/added).
          const nextHidden = existing.hidden && !unhide.has(key) ? 1 : 0;
          // Prevent stale daemons or browser tabs from overwriting a newer room title with an old cached one.
          const existingTitleAt = Number(existing.title_updated_at || 0);
          const incomingTitleAt = Number.isFinite(Number(item.titleUpdatedAt)) ? Number(item.titleUpdatedAt) : 0;
          const allowTitleUpdate =
            !existing.title ||
            existing.title === title ||
            item.titleUpdated === true ||
            (incomingTitleAt > 0 && incomingTitleAt >= existingTitleAt) ||
            existingTitleAt === 0;
          const nextTitle = (title && allowTitleUpdate) ? title : (existing.title || `Room ${number}`);
          const nextTitleAt =
            item.titleUpdated === true && title
              ? now
              : allowTitleUpdate && title && title !== existing.title
                ? Math.max(incomingTitleAt, existingTitleAt)
                : existingTitleAt;
          const nextHost = hostToken || existing.host_token || null;
          const nextEnded = existing.ended || ended ? 1 : 0;
          const nextMembers = (Array.isArray(item.memberTokens) || Array.isArray(item.removeMemberNames))
            ? mergeMemberTokens(existing.member_tokens, item.memberTokens, item.removeMemberNames, key)
            : (existing.member_tokens || null);
          const nextSort = focusNorm === key ? 0 : (existing.sort_order > 0 ? existing.sort_order : i + 10);
          // Prevent stale devices/tabs from rolling back a rotated passcode.
          const existingPwdAt = Number(existing.pwd_updated_at || 0);
          const incomingPwdAt = Number.isFinite(Number(item.pwdUpdatedAt)) ? Number(item.pwdUpdatedAt) : 0;
          const allowPwdUpdate =
            !existing.pwd ||
            existing.pwd === pwd ||
            item.pwdRotated === true ||
            (incomingPwdAt > 0 && incomingPwdAt >= existingPwdAt) ||
            (existingPwdAt === 0) ||
            focusNorm === key ||
            unhide.has(key);
          const nextPwd = allowPwdUpdate ? pwd : existing.pwd;
          const nextPwdAt =
            item.pwdRotated === true
              ? now
              : allowPwdUpdate && pwd !== existing.pwd
                ? Math.max(incomingPwdAt, existingPwdAt)
                : existingPwdAt;
          this.sql.exec(
            "UPDATE box_rooms SET number = ?, pwd = ?, title = ?, host_token = ?, member_tokens = ?, ended = ?, hidden = ?, sort_order = ?, updated_at = ?, pwd_updated_at = ?, title_updated_at = ? WHERE room_key = ?",
            number,
            nextPwd,
            nextTitle,
            nextHost,
            nextMembers,
            nextEnded,
            nextHidden,
            nextSort,
            now,
            nextPwdAt,
            nextTitleAt,
            key,
          );
        } else {
          const total = this.one("SELECT COUNT(*) AS n FROM box_rooms WHERE hidden = 0").n;
          if (total >= MAX_ROOMS_PER_BOX) continue;
          const sortOrder = focusNorm === key ? 0 : i + 10;
          const nextMembers = Array.isArray(item.memberTokens)
            ? mergeMemberTokens(null, item.memberTokens, item.removeMemberNames, key)
            : null;
          const initPwdAt = item.pwdRotated === true ? now : (Number.isFinite(Number(item.pwdUpdatedAt)) ? Number(item.pwdUpdatedAt) : 0);
          const initTitleAt = item.titleUpdated === true ? now : (Number.isFinite(Number(item.titleUpdatedAt)) ? Number(item.titleUpdatedAt) : 0);
          this.sql.exec(
            "INSERT INTO box_rooms (room_key, number, pwd, title, host_token, member_tokens, ended, hidden, sort_order, updated_at, pwd_updated_at, title_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
            key,
            number,
            pwd,
            title || `Room ${number}`,
            hostToken,
            nextMembers,
            ended,
            sortOrder,
            now,
            initPwdAt,
            initTitleAt,
          );
        }
      }
      if (focusNorm) {
        this.sql.exec("UPDATE box_rooms SET sort_order = sort_order + 1 WHERE room_key != ? AND sort_order < 100000", focusNorm);
        this.sql.exec("UPDATE box_rooms SET sort_order = 0 WHERE room_key = ?", focusNorm);
      }
      this.sql.exec("UPDATE box_meta SET version = version + 1, updated_at = ? WHERE id = 1", now);
    });

    return ok(this.snapshot());
  }

  hideRoom(tokenHash, rawKey) {
    if (!this.auth(tokenHash)) return fail(401, "unauthorized", "Invalid sync box credential.");
    const key = String(rawKey || "").replace(/-/g, "").trim();
    if (!/^\d{9}$/.test(key)) return fail(400, "bad_request", "Invalid room key.");
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const existing = this.one("SELECT room_key FROM box_rooms WHERE room_key = ?", key);
      if (existing) {
        this.sql.exec("UPDATE box_rooms SET hidden = 1, member_tokens = NULL, updated_at = ? WHERE room_key = ?", now, key);
      } else {
        const number = `${key.slice(0, 3)}-${key.slice(3, 6)}-${key.slice(6)}`;
        this.sql.exec(
          "INSERT INTO box_rooms (room_key, number, pwd, title, host_token, member_tokens, ended, hidden, sort_order, updated_at, pwd_updated_at, title_updated_at) VALUES (?, ?, '', '', NULL, NULL, 0, 1, 9999, ?, 0, 0)",
          key,
          number,
          now,
        );
      }
      // Cap hidden tombstones so long-lived boxes do not accumulate unbounded SQLite rows.
      const hiddenTotal = this.one("SELECT COUNT(*) AS n FROM box_rooms WHERE hidden = 1").n;
      if (hiddenTotal > MAX_HIDDEN_TOMBSTONES) {
        this.sql.exec(
          "DELETE FROM box_rooms WHERE room_key IN (SELECT room_key FROM box_rooms WHERE hidden = 1 ORDER BY updated_at ASC LIMIT ?)",
          hiddenTotal - MAX_HIDDEN_TOMBSTONES,
        );
      }
      this.sql.exec("UPDATE box_meta SET version = version + 1, updated_at = ? WHERE id = 1", now);
    });
    return ok(this.snapshot());
  }

  createClaim(tokenHash, { codeHash, ttlMs = DEFAULT_CLAIM_TTL_MS }) {
    if (!this.auth(tokenHash)) return fail(401, "unauthorized", "Invalid sync box credential.");
    const now = Date.now();
    const clampedTtl = Math.max(30_000, Math.min(Number(ttlMs) || DEFAULT_CLAIM_TTL_MS, 15 * 60 * 1000));
    const expiresAt = now + clampedTtl;
    this.sql.exec("DELETE FROM box_claims WHERE expires_at <= ? OR used_at IS NOT NULL", now);
    const active = this.one("SELECT COUNT(*) AS n FROM box_claims").n;
    if (active >= MAX_ACTIVE_CLAIMS) {
      // Evict oldest active ticket so legitimate user never hits a dead end.
      this.sql.exec("DELETE FROM box_claims WHERE code_hash IN (SELECT code_hash FROM box_claims ORDER BY created_at ASC LIMIT ?)", active - MAX_ACTIVE_CLAIMS + 1);
    }
    this.sql.exec("INSERT INTO box_claims (code_hash, expires_at, created_at, used_at) VALUES (?, ?, ?, NULL)", codeHash, expiresAt, now);
    return ok({ expiresAt: new Date(expiresAt).toISOString() }, 201);
  }

  redeemClaim({ codeHash, newSessionHash, label = "browser" }) {
    if (!this.exists || !codeHash || !newSessionHash) {
      return fail(401, "invalid_claim", "This room browser ticket is invalid or has expired.");
    }
    const now = Date.now();
    let result = null;
    this.ctx.storage.transactionSync(() => {
      const row = this.one("SELECT code_hash, expires_at, used_at FROM box_claims WHERE code_hash = ?", codeHash);
      if (!row || row.used_at !== null || row.expires_at <= now) {
        result = fail(401, "invalid_claim", "This room browser ticket is invalid or has expired.");
        return;
      }
      this.sql.exec("UPDATE box_claims SET used_at = ? WHERE code_hash = ?", now, codeHash);
      const count = this.one("SELECT COUNT(*) AS n FROM box_sessions").n;
      if (count >= MAX_SESSIONS) {
        this.sql.exec("DELETE FROM box_sessions WHERE token_hash IN (SELECT token_hash FROM box_sessions ORDER BY last_used_at ASC LIMIT ?)", count - MAX_SESSIONS + 1);
      }
      this.sql.exec("INSERT INTO box_sessions (token_hash, label, created_at, last_used_at) VALUES (?, ?, ?, ?)", newSessionHash, label, now, now);
      result = ok(this.snapshot());
    });
    if (result.status === 200) this.touch();
    return result;
  }
}
