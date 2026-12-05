// One SQLite-backed Durable Object per rate-limit bucket (per caller IP + category: room creation,
// wrong credentials, OAuth client registration, OAuth authorize/token). Persisting hits in DO SQLite
// ensures hourly caps survive DO hibernation, eviction, and Worker deploys.
import { DurableObject } from "cloudflare:workers";

export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS hits_at ON hits (at)");
  }

  prune(cutoff) {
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
    return true;
  }
}
