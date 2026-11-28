import { DurableObject } from "cloudflare:workers";

// Source limits survive isolate eviction. Separate creation and credential
// buckets ensure every failed v1 credential contributes to the same lockout.
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (kind TEXT NOT NULL, at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS hits_time ON hits(at); CREATE TABLE IF NOT EXISTS lockout (until_at INTEGER NOT NULL)");
  }
  count(windowMs, kind = "create") {
    this.sql.exec("DELETE FROM hits WHERE at <= ?", Date.now() - windowMs);
    return this.sql.exec("SELECT COUNT(*) AS n FROM hits WHERE kind = ?", kind).one().n;
  }
  allow(max, windowMs) {
    const allowed = this.ctx.storage.transactionSync(() => {
      if (this.count(windowMs) >= max) return false;
      this.sql.exec("INSERT INTO hits VALUES ('create', ?)", Date.now());
      return true;
    });
    if (allowed) this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + windowMs));
    return allowed;
  }
  blocked() { return this.sql.exec("SELECT 1 FROM lockout WHERE until_at > ? LIMIT 1", Date.now()).toArray().length > 0; }
  noteFailure(max, windowMs) {
    this.ctx.storage.transactionSync(() => {
      this.count(windowMs, "wrong");
      this.sql.exec("INSERT INTO hits VALUES ('wrong', ?)", Date.now());
      if (this.count(windowMs, "wrong") >= max && !this.blocked()) {
        this.sql.exec("DELETE FROM lockout");
        this.sql.exec("INSERT INTO lockout VALUES (?)", Date.now() + windowMs);
      }
    });
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + windowMs));
  }
  async alarm() {
    this.sql.exec("DELETE FROM hits WHERE at <= ?", Date.now() - 3600000);
    this.sql.exec("DELETE FROM lockout WHERE until_at <= ?", Date.now());
  }
}
