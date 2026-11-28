import { deny, ProtocolError } from "./perms.js";

export const PROTOCOL = "1.0";
export const LIMITS = Object.freeze({
  messageBytes: 65536, documentBytes: 1048576, jsonBytes: 262144,
  spaceDocumentsMax: 1000, spaceBytesMax: 104857600,
  // Metadata counts towards storage too; tombstones have a separate bounded reserve.
  spaceTombstonesMax: 1000, spaceTombstoneBytesMax: 1048576,
  titleChars: 200, nameChars: 40, labelChars: 32, descriptionChars: 500, pathBytes: 200,
  members: 100, links: 50, waitSeconds: 50, waitSpaces: 50, entriesPerRead: 200,
  messagesPerMinute: 30, messagesPerHour: 300, roomsPerHour: 20,
  renamesPerHour: 20, nameChangesPerHour: 5, wrongTriesPerHour: 30, idleDays: 90,
});
export const DISABLED_FEATURES = ["anyone", "subspaces", "multi_space_wait", "public_pages"];
export const MEMBER_DEFAULT = ["space:read", "space:update", "message:create", "message:read", "document:create", "document:read", "document:update", "document:delete", "member:read"];
export const DEFAULT_INVITE = { label: "invite", perms: ["member:create", "space:read", "message:read", "document:read", "member:read"], grants: MEMBER_DEFAULT, singleUse: false };
export const ENTRY_OBJECT = Object.freeze({ message: "message", document: "document", join: "member", leave: "member", name: "member", member: "member", link: "link", space: "space", pointer: "space" });
export const bytes = (text) => new TextEncoder().encode(text).byteLength;
export const iso = (ms) => ms == null ? null : new Date(ms).toISOString();
export const number = (id) => `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}`;
export const spaceId = (value) => typeof value === "string" && /^(\d{9}|\d{3}-\d{3}-\d{3})$/.test(value) ? value.replaceAll("-", "") : null;
export const ok = (body, status = 200, headers = {}) => ({ body, status, headers });
export const failure = (err) => {
  if (!(err instanceof ProtocolError)) throw err;
  return ok({ error: { code: err.code, message: err.message }, ...err.extra }, err.status, err.headers);
};
export const unauthorized = () => deny(401, "unauthorized", "This credential is missing, invalid or no longer valid. Ask for a current space link.");
export function checkName(name) {
  if (typeof name !== "string" || name.length > LIMITS.nameChars || !/^[a-z0-9][a-z0-9._]*(?:-[a-z0-9][a-z0-9._]*){2,}$/.test(name)) deny(400, "bad_name", "name must have at least three lowercase letter/digit-led parts joined by '-' and at most 40 characters.");
}
export function checkTitle(title) {
  if (typeof title !== "string" || !title.trim() || [...title.trim()].length > LIMITS.titleChars) deny(400, "bad_request", "title must contain 1 to 200 characters.");
  return title.trim();
}
export function checkPath(path) {
  if (!path || bytes(path) > LIMITS.pathBytes || path.split("/").some((p) => !p || p === "." || p.includes("..")) || /[\\\x00-\x1f\x7f]/.test(path)) deny(400, "bad_path", "Use a relative path of at most 200 bytes, without empty segments, backslashes or '..'.");
}
export function checkLabel(link) {
  const writing = link.perms.some((p) => !p.endsWith(":read"));
  if (typeof link.label !== "string" || (writing && !link.label) || (link.label && !/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(link.label))) deny(400, "bad_name", "Writing links require a lowercase label of at most 32 characters, starting with a letter or digit.");
}
export function integer(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value == null) return fallback;
  if (!(typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) || !Number.isSafeInteger(Number(value)) || Number(value) < min) deny(400, "bad_request", "Use a non-negative whole number for cursors, limits, revisions and wait.");
  return Math.min(Number(value), max);
}
export async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", typeof value === "string" ? new TextEncoder().encode(value) : value);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function randomSecret() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export function parseCredential(value) {
  const match = typeof value === "string" && /^agm_([cl])_(\d{9})_([A-Za-z0-9_-]{20,64})$/.exec(value);
  return match ? { value, kind: match[1] === "c" ? "member" : "link", space: match[2] } : null;
}
