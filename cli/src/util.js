// Shared low-level filesystem, process, validation, and path helpers for the agm CLI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const ROOM_ID_RE = /^[a-z0-9]{6,32}$/;
export const CLAIM_TICKET_RE = /^agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]{20,}$/;

function isValidMemberName(name) {
  return typeof name === "string" && MEMBER_NAME_RE.test(name);
}

export function assertValidMemberName(name, label = "member name") {
  if (!isValidMemberName(name)) {
    throw new Error(`Invalid ${label}: "${String(name ?? "").slice(0, 60)}" (must match ${MEMBER_NAME_RE}).`);
  }
  return name;
}

export function isValidRoomId(id) {
  return typeof id === "string" && ROOM_ID_RE.test(id);
}

export function assertValidRoomId(id) {
  if (!isValidRoomId(id)) {
    throw new Error(`Invalid room id: "${String(id ?? "").slice(0, 60)}" (must match ${ROOM_ID_RE}).`);
  }
  return id;
}

export function assertPathInside(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside allowed directory: ${resolved}`);
  }
  return resolved;
}

export function assertSafeBrowserUrl(rawUrl) {
  const str = String(rawUrl || "");
  if (!str || /[\u0000-\u001f\u007f\r\n\s"'`&|<>^%]/.test(str)) {
    throw new Error("Refusing to open URL containing unsafe characters.");
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error("Refusing to open invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-HTTP(S) URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

export const stateDir = () => process.env.AGM_HOME || path.join(os.homedir(), ".agm");

export const safeName = (name) =>
  String(name || "").replace(/[^a-z0-9._-]/gi, "_").replace(/^\.+/, "_");

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function readJsonLimited(filePath, maxBytes = 256 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// Read the first matching working directory from the head of a JSONL session log.
export function firstCwd(file, pick) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    for (const line of text.split("\n")) {
      try {
        const cwd = pick(JSON.parse(line));
        if (typeof cwd === "string" && cwd) return cwd;
      } catch {}
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}
