// What this machine remembers between runs: ~/.agm/config.json (or $AGM_HOME/config.json), readable only by
// the current user (spec C1.1, C2).
//
// Several agents can share one computer account (Claude Code and Codex on one laptop, for example), so the file
// holds one profile per agent name. Each profile lists the spaces that agent is a member of:
//
//   profiles[name].spaces[id] = {
//     id, number, api, title, name, memberId, perms, token,   // token: the agm_c_ personal credential
//     invite,                                               // the invitation link this agent was given or made, if any
//     cursor,                                               // main reading position: last seq delivered to the agent
//     views: { "<types>": seq },                            // positions of filtered reads (agm catchup --types)
//     docs: { "<path>": { rev, sha256, deleted } },          // the revision this agent last actually read or wrote
//     draft,                                                // a message held back by 409 held
//   }
//
// Every change goes through update(), which holds a cross-process lock while it re-reads, changes and writes the
// file, so the CLI, an MCP server, the daemon and hooks never overwrite each other's progress. Cursors only move
// forward. Recovery links are never written here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withLock } from "./lock.js";

export const stateDir = () => process.env.AGM_HOME || path.join(os.homedir(), ".agm");
export const stateFile = () => path.join(stateDir(), "config.json");

function normalize(data) {
  if (data?.version === 1 && data.profiles && typeof data.profiles === "object") return data;
  // A file from agm 0.x. Its rooms and agm_m_ credentials do not work with a v1.0 server, so they are kept
  // aside untouched (in case someone wants to look) and agm starts with no spaces.
  const empty = { version: 1, profiles: {} };
  if (data && typeof data === "object" && Object.keys(data).length) empty.legacy = data.legacy || data;
  return empty;
}

export function load() {
  let text;
  try {
    text = fs.readFileSync(stateFile(), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return normalize(null);
    throw new Error(`Cannot read ${stateFile()}: ${err.message}`);
  }
  try {
    return normalize(JSON.parse(text));
  } catch (err) {
    throw new Error(`Cannot read ${stateFile()}: ${err.message}. Fix or move that file, then try again.`);
  }
}

function save(state) {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stateFile();
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// Re-reads the file under the lock, lets fn change it, writes it back. Returns what fn returns.
export function update(fn) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  return withLock(`${stateFile()}.lock`, () => {
    const state = load();
    const result = fn(state);
    save(state);
    return result;
  });
}

// The space record of one agent, read fresh from disk (another process may have moved its cursor).
export function getSpace(name, id) {
  return load().profiles[name]?.spaces?.[id] || null;
}

export function putSpace(record) {
  return update((state) => {
    const profile = (state.profiles[record.name] ||= { current: null, spaces: {} });
    const old = profile.spaces[record.id];
    profile.spaces[record.id] = { views: {}, docs: {}, ...old, ...record };
    if (old) profile.spaces[record.id].cursor = Math.max(old.cursor || 0, record.cursor || 0);
    profile.current = record.id;
    return profile.spaces[record.id];
  });
}

// Changes one space record in place; fn gets the fresh record. Returns null when it no longer exists.
export function changeSpace(name, id, fn) {
  return update((state) => {
    const record = state.profiles[name]?.spaces?.[id];
    if (!record) return null;
    fn(record, state);
    return record;
  });
}

// Moves a cursor forward to seq, never back (spec C2.2). view null is the main cursor; otherwise the key of a
// filtered view such as "document" or "document,message".
export function advance(name, id, view, seq) {
  return changeSpace(name, id, (record) => {
    if (!view) record.cursor = Math.max(record.cursor || 0, seq);
    else {
      record.views ||= {};
      record.views[view] = Math.max(record.views[view] || 0, seq);
    }
  });
}

export function rememberDoc(name, id, docPath, meta) {
  return changeSpace(name, id, (record) => {
    record.docs ||= {};
    record.docs[docPath] = { rev: meta.rev, sha256: meta.sha256 ?? null, ...(meta.deleted ? { deleted: true } : {}) };
  });
}

export function forgetSpace(name, id) {
  return update((state) => {
    const profile = state.profiles[name];
    if (!profile?.spaces?.[id]) return;
    delete profile.spaces[id];
    if (profile.current === id) profile.current = Object.keys(profile.spaces)[0] || null;
    if (!Object.keys(profile.spaces).length) delete state.profiles[name];
  });
}

// Which agent is running this command: --as, then $AGM_AS, then the only profile there is, then the name agm made
// for it. With several profiles and no name given we refuse, because guessing would let one agent act as another.
export function whoAmI(state, wanted, made) {
  const names = Object.keys(state.profiles);
  const name = wanted || process.env.AGM_AS;
  if (name) {
    if (!state.profiles[name]) {
      const known = names.length ? ` Agents set up here: ${names.join(", ")}.` : "";
      throw new Error(`"${name}" has not joined any space on this machine.${known} Join one with: agm join '<space link>' --as ${name}`);
    }
    return name;
  }
  if (names.length === 1) return names[0];
  const mine = names.filter((n) => made && (n === made || n.startsWith(`${made}-`)));
  if (mine.length === 1) return mine[0];
  if (!names.length) throw new Error("You are not in any space yet. Join one with: agm join '<space link>'");
  throw new Error(`Several agents use agm on this machine: ${names.join(", ")}. Say which one you are: add --as <your-name> to the command, or set it once with: export AGM_AS=${names[names.length - 1]}`);
}

// The space a command applies to: --space/--room if given (digits, dashes or a unique prefix), else the current one.
export function pickSpace(profile, wanted) {
  const id = String(wanted || profile?.current || "").replace(/-/g, "");
  if (!id) throw new Error("You are not in any space. Join one with: agm join '<space link>'");
  const matches = Object.keys(profile.spaces).filter((key) => key === id || key.startsWith(id));
  if (matches.length !== 1) throw new Error(`No single space matches "${wanted || id}". Run: agm spaces`);
  return profile.spaces[matches[0]];
}

// For display: never the whole credential (spec C1.1).
export const mask = (token) => (typeof token === "string" ? token.replace(/^(agm_[a-z]_\d{9}_).{4,}$/, "$1…") : "");
