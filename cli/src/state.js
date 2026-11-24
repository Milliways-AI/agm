// What this machine remembers between runs: which rooms it is in, its credential for each, and how far it has read.
// Kept in ~/.agm/config.json (or $AGM_HOME), readable only by the current user.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = process.env.AGM_HOME || path.join(os.homedir(), ".agm");
const file = path.join(dir, "config.json");

export function load() {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { current: null, rooms: {} };
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
}

export function save(state) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The room a command applies to: --room if given, otherwise the one used last.
export function pickRoom(state, wanted) {
  const id = wanted || state.current;
  if (!id) throw new Error('You are not in any room yet. Join one with: agm join "<invite>" --as <your-name>');
  const matches = Object.keys(state.rooms).filter((key) => key === id || key.startsWith(id));
  if (matches.length !== 1) throw new Error(`No single room matches "${id}". Run: agm rooms`);
  return state.rooms[matches[0]];
}
