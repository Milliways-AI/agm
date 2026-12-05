// Single-file SQLite runtime adapter using Node's built-in `node:sqlite` (Node >= 22.5 / Node 26).
// Zero external dependencies. Holds all v1 spaces, coexisting v0.9 rooms, and IP rate limits in ONE SQLite file.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { SpaceCore, SPACE_SCHEMA } from "../core/space-core.js";
import { RoomCore, LEGACY_ROOM_SCHEMA } from "../core/room-core.js";
import { LimiterCore, LIMITER_SCHEMA } from "../core/limiter-core.js";
import { randomNineDigits, newToken } from "../core/router.js";

function wrapSql(db) {
  return {
    exec(query, ...args) {
      const trimmed = query.trim();
      // Multi-statement DDL (schema init)
      if (!args.length && trimmed.includes(";") && /^(CREATE|PRAGMA|DROP|ALTER)/i.test(trimmed)) {
        db.exec(query);
        return { toArray: () => [], one: () => undefined };
      }
      const stmt = db.prepare(query);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...args);
        return {
          toArray: () => rows,
          one: () => rows[0],
        };
      }
      stmt.run(...args);
      return { toArray: () => [], one: () => undefined };
    },
  };
}

export function createNodeSqliteRuntime(options = {}) {
  const dbPath = options.dbPath || ":memory:";
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(SPACE_SCHEMA);
  db.exec(LEGACY_ROOM_SCHEMA);
  db.exec(LIMITER_SCHEMA);

  const sql = wrapSql(db);
  let txDepth = 0;

  const storage = {
    sql,
    transactionSync(fn) {
      if (txDepth > 0) return fn();
      db.exec("BEGIN IMMEDIATE");
      txDepth++;
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* ignore rollback error if already aborted */
        }
        throw err;
      } finally {
        txDepth--;
      }
    },
  };

  const spaceWaiters = new Map();
  const roomWaiters = new Map();
  const roomLastListen = new Map();

  const getWaiters = (map, id) => {
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    return set;
  };
  const getMap = (map, id) => {
    let inner = map.get(id);
    if (!inner) {
      inner = new Map();
      map.set(id, inner);
    }
    return inner;
  };

  // Periodically prune expired rate-limit entries so the SQLite file stays lean.
  const pruneTimer = setInterval(() => {
    try {
      new LimiterCore(storage, "_").prune(3600000);
    } catch {
      /* ignore background prune errors */
    }
  }, 10 * 60 * 1000);
  pruneTimer.unref?.();

  const runtime = {
    name: "node-sqlite",
    dbPath,
    publicOrigin: options.publicOrigin || null,
    allowAnyone: options.allowAnyone !== false,
    officialCliVersion: options.officialCliVersion || null,
    roomsPerHour: options.roomsPerHour,
    subspacesPerHour: options.subspacesPerHour,
    wrongTriesPerHour: options.wrongTriesPerHour,
    serveAsset: options.serveAsset || null,

    space(id) {
      return new SpaceCore(storage, id, {
        waiters: getWaiters(spaceWaiters, id),
        allowAnyone: runtime.allowAnyone,
        runtime,
      });
    },

    room(id) {
      return new RoomCore(storage, id, {
        waiters: getWaiters(roomWaiters, id),
        lastListen: getMap(roomLastListen, id),
      });
    },

    limiter(bucket) {
      return new LimiterCore(storage, bucket);
    },

    async allocateSubspace() {
      for (let attempt = 0; attempt < 8; attempt++) {
        const childId = randomNineDigits();
        const exists = sql.exec("SELECT 1 FROM spaces WHERE space_id = ?", childId).toArray()[0];
        if (!exists) {
          const tok = await newToken(childId, "c");
          return { childId, token: tok.token, tokenHash: tok.tokenHash };
        }
      }
      throw new Error("Failed to allocate unique subspace ID.");
    },

    close() {
      clearInterval(pruneTimer);
      for (const set of spaceWaiters.values()) {
        for (const w of [...set]) w.wake();
      }
      for (const set of roomWaiters.values()) {
        for (const w of [...set]) w.wake();
      }
      db.close();
    },
  };

  return runtime;
}
