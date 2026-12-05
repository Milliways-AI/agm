// Durable Object storing OAuth 2.1 clients, authorization codes, grants, tokens, and per-grant authorized rooms.
import { DurableObject } from "cloudflare:workers";

export class McpAuth extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
        client_secret_hash TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT,
        scope TEXT,
        default_member TEXT,
        rooms_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_grants (
        grant_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        default_member TEXT,
        resource TEXT,
        scope TEXT,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens (grant_id);
      CREATE INDEX IF NOT EXISTS oauth_codes_exp ON oauth_codes (expires_at);
      CREATE INDEX IF NOT EXISTS oauth_tokens_exp ON oauth_tokens (expires_at);
      CREATE TABLE IF NOT EXISTS grant_rooms (
        grant_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        number TEXT NOT NULL,
        title TEXT NOT NULL,
        member TEXT NOT NULL,
        member_token TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (grant_id, room_id)
      );
    `);
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0] || null;
  }

  pruneExpired() {
    const now = Date.now();
    this.sql.exec("DELETE FROM oauth_codes WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM oauth_tokens WHERE expires_at <= ?", now);
  }

  registerClient({ clientId, clientName, redirectUris, authMethod, clientSecretHash }) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      clientId,
      clientName || "",
      JSON.stringify(redirectUris),
      authMethod || "none",
      clientSecretHash || null,
      now,
    );
    return {
      clientId,
      clientName: clientName || "",
      redirectUris,
      authMethod: authMethod || "none",
      createdAt: now,
    };
  }

  getClient(clientId) {
    const row = this.one("SELECT * FROM oauth_clients WHERE client_id = ?", clientId);
    if (!row) return null;
    return {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUris: JSON.parse(row.redirect_uris),
      authMethod: row.token_endpoint_auth_method,
      clientSecretHash: row.client_secret_hash,
      createdAt: row.created_at,
    };
  }

  saveCode({ codeHash, clientId, redirectUri, codeChallenge, resource, scope, defaultMember, rooms, expiresAt }) {
    this.pruneExpired();
    this.sql.exec(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, scope, default_member, rooms_json, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      codeHash,
      clientId,
      redirectUri,
      codeChallenge,
      resource || null,
      scope || "",
      defaultMember || null,
      JSON.stringify(rooms || []),
      expiresAt,
    );
    return { ok: true };
  }

  // Atomic one-time consume: returns the code record and deletes it immediately.
  consumeCode(codeHash) {
    const row = this.one("SELECT * FROM oauth_codes WHERE code_hash = ?", codeHash);
    if (!row) return null;
    this.sql.exec("DELETE FROM oauth_codes WHERE code_hash = ?", codeHash);
    if (row.expires_at <= Date.now()) return null;
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      resource: row.resource,
      scope: row.scope,
      defaultMember: row.default_member,
      rooms: JSON.parse(row.rooms_json),
    };
  }

  createGrant({ grantId, clientId, defaultMember, resource, scope, rooms, accessTokenHash, accessExpiresAt, refreshTokenHash, refreshExpiresAt }) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO oauth_grants (grant_id, client_id, default_member, resource, scope, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      grantId,
      clientId,
      defaultMember || null,
      resource || null,
      scope || "",
      now,
    );
    for (const r of rooms || []) {
      this.sql.exec(
        `INSERT OR REPLACE INTO grant_rooms (grant_id, room_id, number, title, member, member_token, joined_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        grantId,
        r.roomId,
        r.number,
        r.title || r.number,
        r.member,
        r.memberToken,
        now,
      );
    }
    this.sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, ?)",
      accessTokenHash,
      grantId,
      accessExpiresAt,
    );
    if (refreshTokenHash) {
      this.sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, ?)",
        refreshTokenHash,
        grantId,
        refreshExpiresAt,
      );
    }
    return { ok: true };
  }

  resolveAccessToken(tokenHash) {
    const tok = this.one("SELECT grant_id, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'", tokenHash);
    if (!tok) return null;
    if (tok.expires_at <= Date.now()) {
      this.sql.exec("DELETE FROM oauth_tokens WHERE token_hash = ?", tokenHash);
      return null;
    }
    const grant = this.one("SELECT * FROM oauth_grants WHERE grant_id = ? AND revoked_at IS NULL", tok.grant_id);
    if (!grant) return null;
    const rooms = this.sql
      .exec("SELECT room_id, number, title, member, member_token FROM grant_rooms WHERE grant_id = ? ORDER BY joined_at", grant.grant_id)
      .toArray()
      .map((r) => ({
        roomId: r.room_id,
        number: r.number,
        title: r.title,
        member: r.member,
        memberToken: r.member_token,
      }));
    return {
      grantId: grant.grant_id,
      clientId: grant.client_id,
      defaultMember: grant.default_member,
      resource: grant.resource,
      scope: grant.scope,
      rooms,
    };
  }

  refreshGrant({ refreshTokenHash, clientId, newAccessTokenHash, accessExpiresAt, newRefreshTokenHash, refreshExpiresAt }) {
    this.pruneExpired();
    const tok = this.one("SELECT grant_id, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", refreshTokenHash);
    if (!tok) return { ok: false, error: "invalid_grant" };
    if (tok.expires_at <= Date.now()) {
      this.sql.exec("DELETE FROM oauth_tokens WHERE token_hash = ?", refreshTokenHash);
      return { ok: false, error: "invalid_grant" };
    }

    const grant = this.one("SELECT * FROM oauth_grants WHERE grant_id = ? AND revoked_at IS NULL", tok.grant_id);
    if (!grant) return { ok: false, error: "invalid_grant" };
    if (clientId && grant.client_id !== clientId) return { ok: false, error: "invalid_client" };

    // Rotate refresh token atomically (single use)
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM oauth_tokens WHERE token_hash = ?", refreshTokenHash);
      this.sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, ?)",
        newAccessTokenHash,
        grant.grant_id,
        accessExpiresAt,
      );
      this.sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, ?)",
        newRefreshTokenHash,
        grant.grant_id,
        refreshExpiresAt,
      );
    });
    return { ok: true, scope: grant.scope || "" };
  }

  addRoomToGrant(grantId, { roomId, number, title, member, memberToken }) {
    const grant = this.one("SELECT grant_id FROM oauth_grants WHERE grant_id = ? AND revoked_at IS NULL", grantId);
    if (!grant) return { ok: false };
    this.sql.exec(
      `INSERT OR REPLACE INTO grant_rooms (grant_id, room_id, number, title, member, member_token, joined_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      grantId,
      roomId,
      number,
      title || number,
      member,
      memberToken,
      Date.now(),
    );
    // Remember the first member name chosen if default_member was empty
    this.sql.exec("UPDATE oauth_grants SET default_member = COALESCE(default_member, ?) WHERE grant_id = ?", member, grantId);
    return { ok: true };
  }

  updateRoomMeta(grantId, roomId, { title, member }) {
    if (title) {
      this.sql.exec("UPDATE grant_rooms SET title = ? WHERE grant_id = ? AND room_id = ?", title, grantId, roomId);
    }
    if (member) {
      this.sql.exec("UPDATE grant_rooms SET member = ? WHERE grant_id = ? AND room_id = ?", member, grantId, roomId);
    }
    return { ok: true };
  }
}
