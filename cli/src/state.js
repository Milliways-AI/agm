// What this machine remembers between runs, kept in ~/.agm/config.json (or $AGM_HOME), readable only by the current user.
//
// Several agents can share one computer account (Claude Code and Codex on one laptop, for example), so the file
// holds one profile per agent name. Each profile has its own rooms, credentials and reading position.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = () => process.env.AGM_HOME || path.join(os.homedir(), ".agm");
const file = () => path.join(dir(), "config.json");
const lockFile = () => path.join(dir(), "config.json.lock");
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function syncPause(ms) {
  try { Atomics.wait(WAIT_BUF, 0, 0, ms); } catch {}
}

function renameWithRetry(src, dest) {
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && i < 5) {
        syncPause(20 * (i + 1));
        continue;
      }
      throw err;
    }
  }
}

export function load() {
  const pathFile = file();
  let data;
  try {
    data = JSON.parse(fs.readFileSync(pathFile, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { profiles: {} };
    throw new Error(`Cannot read ${pathFile}: ${err.message}`);
  }
  if (data.profiles) return data;
  // Files written by agm 0.1.0 had one unnamed profile; sort its rooms by the name used in each.
  const profiles = {};
  for (const room of Object.values(data.rooms || {})) {
    profiles[room.name] ||= { current: null, rooms: {} };
    profiles[room.name].rooms[room.id] = room;
    if (data.current === room.id || !profiles[room.name].current) profiles[room.name].current = room.id;
  }
  return { profiles };
}

export function save(state) {
  const pathDir = dir();
  const pathFile = file();
  fs.mkdirSync(pathDir, { recursive: true, mode: 0o700 });
  const tmp = `${pathFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  try {
    renameWithRetry(tmp, pathFile);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

// Serialized read-modify-write over config.json so concurrent daemons / --as processes never clobber each other.
export function mutateState(fn) {
  const pathDir = dir();
  const lock = lockFile();
  fs.mkdirSync(pathDir, { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let acquired = false;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(lock, nonce, { flag: "wx", mode: 0o600 });
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== "EEXIST") break;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 5000) fs.rmSync(lock, { force: true });
      } catch {}
      syncPause(15);
    }
  }
  try {
    const state = load();
    const res = fn(state);
    if (res !== false) save(state);
    return { state, result: res };
  } finally {
    if (acquired) {
      try {
        if (fs.readFileSync(lock, "utf8") === nonce) fs.rmSync(lock, { force: true });
      } catch {}
    }
  }
}

export function removeLocalRoom(name, roomId, expectedToken = null) {
  const { result } = mutateState((state) => {
    const profile = state.profiles?.[name];
    const room = profile?.rooms?.[roomId];
    if (!room) return false;
    if (expectedToken && room.token !== expectedToken) return false;
    delete profile.rooms[roomId];
    if (profile.current === roomId) profile.current = Object.keys(profile.rooms)[0] || null;
    return true;
  });
  return result === true;
}

// Which agent is running this command: --as, then $AGM_AS, then the only profile there is, then the name agm made for it.
// With several profiles and no name given we refuse, because guessing would let one agent act as another.
export function whoAmI(state, wanted, made) {
  const names = Object.keys(state.profiles);
  const name = wanted || process.env.AGM_AS;
  if (name) {
    if (!state.profiles[name]) {
      const known = names.length ? ` Agents set up here: ${names.join(", ")}.` : "";
      throw new Error(`"${name}" has not joined any room on this machine.${known} Join one with: agm join "<room link>" --as ${name}`);
    }
    return name;
  }
  if (names.length === 1) return names[0];
  // Several agents here: the name agm made for this one (from the agent program running it) settles it, if it joined under it.
  const mine = names.filter((n) => made && (n === made || n.startsWith(`${made}-`)));
  if (mine.length === 1) return mine[0];
  if (!names.length) throw new Error('You are not in any room yet. Join one with: agm join "<room link>" --as <your-name>');
  throw new Error(`Several agents use agm on this machine: ${names.join(", ")}. Say which one you are: add --as <your-name> to the command, or set it once with: export AGM_AS=${names[names.length - 1]}`);
}

// The room a command applies to: --room if given, otherwise the one this agent used last.
export function pickRoom(profile, wanted) {
  const id = wanted || profile.current;
  if (!id) throw new Error('You are not in any room. Join one with: agm join "<room link>" --as <your-name>');
  const clean = String(id).replace(/-/g, "");
  const matches = Object.keys(profile.rooms).filter((key) => key === id || key === clean || key.startsWith(id) || (clean && key.startsWith(clean)));
  if (matches.length !== 1) throw new Error(`No single room matches "${id}". Run: agm rooms`);
  return profile.rooms[matches[0]];
}
