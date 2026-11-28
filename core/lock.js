// A cross-process lock for agm's state file (spec C2.1).
//
// The CLI, an MCP server, the daemon and the reminder hooks may all run at once on one machine and share
// ~/.agm/config.json. Each read-modify-write happens while holding `<file>.lock`, created atomically with
// O_EXCL. The lock records its owner's pid and time; a lock whose owner has exited, or that is older than
// STALE_MS, is taken over so one crashed process can never wedge every later command.
import fs from "node:fs";

const STALE_MS = 10000;
const WAIT_MS = 15000;
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(pause, 0, 0, ms);

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists, owned by someone else
  }
}

// The lock's owner record, or null when there is none. A lock is created complete (see acquire), so an
// unreadable one is only judged by its age.
function owner(lockFile) {
  let stat;
  try {
    stat = fs.statSync(lockFile);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  let info = {};
  try {
    info = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  } catch {
    // treat as unknown owner
  }
  const age = Date.now() - stat.mtimeMs;
  return { ...info, stale: age > STALE_MS || (Number.isInteger(info.pid) && !alive(info.pid)) };
}

function acquire(lockFile) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + WAIT_MS;
  // The record is written to a private file first and then hard-linked into place: link() fails if the lock
  // exists, and others never see a half-written lock.
  const mine = `${lockFile}.${token}`;
  fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), { mode: 0o600 });
  try {
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      try {
        fs.linkSync(mine, lockFile);
        return token;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const held = owner(lockFile);
      if (held?.stale) {
        // Take over by moving it aside. If what we moved is not the lock we judged stale (its owner released
        // it and someone else locked meanwhile), put it back.
        const aside = `${lockFile}.${token}.stale`;
        try {
          fs.renameSync(lockFile, aside);
          let moved = {};
          try {
            moved = JSON.parse(fs.readFileSync(aside, "utf8"));
          } catch {}
          if (moved.token !== held.token) {
            try {
              fs.linkSync(aside, lockFile);
            } catch {}
          }
          fs.rmSync(aside, { force: true });
        } catch {
          // someone else took it over first
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Another agm process has held ${lockFile} for more than ${WAIT_MS / 1000}s. If no agm is running, delete that file and try again.`);
      sleep(delay + Math.floor(Math.random() * delay));
    }
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

function release(lockFile, token) {
  try {
    if (JSON.parse(fs.readFileSync(lockFile, "utf8")).token === token) fs.rmSync(lockFile, { force: true });
  } catch {
    // already gone or taken over as stale: nothing of ours left to remove
  }
}

// Runs fn while holding the lock. fn must be synchronous so the lock is never held across network waits.
export function withLock(lockFile, fn) {
  const token = acquire(lockFile);
  try {
    return fn();
  } finally {
    release(lockFile, token);
  }
}

export const LOCK_STALE_MS = STALE_MS;
