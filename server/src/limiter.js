// One SQLite-backed Durable Object per rate-limit bucket (per caller IP + category: room creation,
// wrong credentials, OAuth client registration, OAuth authorize/token). Persisting hits in DO SQLite
// ensures hourly caps survive DO hibernation, eviction, and Worker deploys.
import { DurableObject } from "cloudflare:workers";

const IDLE_CLEANUP_MS = 2 * 60 * 60 * 1000;

export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = false;
    this.alarmAt = 0;
    this.ensureSchema();
  }

  ensureSchema() {
    if (this.ready) return;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS hits_at ON hits (at)");
    this.ready = true;
  }

  prune(cutoff) {
    this.ensureSchema();
    this.sql.exec("DELETE FROM hits WHERE at <= ?", cutoff);
  }

  count(windowMs) {
    const cutoff = Date.now() - windowMs;
    this.prune(cutoff);
    return this.sql.exec("SELECT COUNT(*) AS n FROM hits WHERE at > ?", cutoff).one().n;
  }

  allow(max, windowMs) {
    const now = Date.now();
    const cutoff = now - windowMs;
    this.prune(cutoff);
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM hits WHERE at > ?", cutoff).one().n;
    if (n >= max) return false;
    this.sql.exec("INSERT INTO hits (at) VALUES (?)", now);
    const expireAt = now + Math.max(IDLE_CLEANUP_MS, windowMs + 60_000);
    if (expireAt > this.alarmAt) {
      this.alarmAt = expireAt;
      this.ctx.waitUntil(this.ctx.storage.setAlarm(expireAt));
    }
    return true;
  }

  async alarm() {
    this.alarmAt = 0;
    if (!this.ready) return;
    const row = this.sql.exec("SELECT MAX(at) AS latest FROM hits").toArray()[0];
    const latest = row?.latest || 0;
    const now = Date.now();
    if (!latest || now - latest >= IDLE_CLEANUP_MS) {
      await this.ctx.storage.deleteAll();
      this.ready = false;
    } else {
      const nextAt = latest + IDLE_CLEANUP_MS + 60_000;
      this.alarmAt = nextAt;
      await this.ctx.storage.setAlarm(nextAt);
    }
  }
}
