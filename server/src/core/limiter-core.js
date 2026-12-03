// Portable IP rate-limiter and credential-lockout core. Works on Node SQLite and Cloudflare DO.
export const LIMITER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS rate_hits (
    bucket TEXT NOT NULL,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rate_hits_lookup ON rate_hits(bucket, kind, at);
  CREATE TABLE IF NOT EXISTS rate_lockouts (
    bucket TEXT PRIMARY KEY,
    until_at INTEGER NOT NULL
  );
`;

export class LimiterCore {
  constructor(storage, bucket) {
    this.storage = storage;
    this.sql = storage.sql;
    this.bucket = bucket;
  }

  count(windowMs, kind = "create") {
    const cutoff = Date.now() - windowMs;
    this.sql.exec("DELETE FROM rate_hits WHERE bucket = ? AND kind = ? AND at <= ?", this.bucket, kind, cutoff);
    return this.sql.exec("SELECT COUNT(*) AS n FROM rate_hits WHERE bucket = ? AND kind = ?", this.bucket, kind).one().n;
  }

  allow(max, windowMs, kind = "create") {
    const allowed = this.storage.transactionSync(() => {
      if (this.count(windowMs, kind) >= max) return false;
      this.sql.exec("INSERT INTO rate_hits (bucket, kind, at) VALUES (?, ?, ?)", this.bucket, kind, Date.now());
      return true;
    });
    if (allowed && this.storage.setAlarm) {
      this.storage.setAlarm(Date.now() + windowMs);
    }
    return allowed;
  }

  blocked() {
    const now = Date.now();
    const row = this.sql.exec("SELECT until_at FROM rate_lockouts WHERE bucket = ? AND until_at > ?", this.bucket, now).toArray()[0];
    return !!row;
  }

  noteFailure(max, windowMs) {
    const accepted = this.storage.transactionSync(() => {
      if (this.blocked()) return false;
      this.count(windowMs, "wrong");
      this.sql.exec("INSERT INTO rate_hits (bucket, kind, at) VALUES (?, 'wrong', ?)", this.bucket, Date.now());
      if (this.count(windowMs, "wrong") >= max && !this.blocked()) {
        this.sql.exec("INSERT OR REPLACE INTO rate_lockouts (bucket, until_at) VALUES (?, ?)", this.bucket, Date.now() + windowMs);
      }
      return true;
    });
    if (this.storage.setAlarm) {
      this.storage.setAlarm(Date.now() + windowMs);
    }
    return accepted;
  }

  prune(maxWindowMs = 3600000) {
    const now = Date.now();
    this.sql.exec("DELETE FROM rate_hits WHERE at <= ?", now - maxWindowMs);
    this.sql.exec("DELETE FROM rate_lockouts WHERE until_at <= ?", now);
  }
}
