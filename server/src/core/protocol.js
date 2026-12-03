// Shared v1 protocol constants, validators and crypto helpers. Zero runtime dependencies.
import { ProtocolError, deny, PARTICIPANT_PERMS_V1 } from "./perms.js";

export const PROTOCOL = "1.0";
export const LEGACY_PROTOCOL = "0.9";

export const LIMITS = Object.freeze({
  titleChars: 200,
  nameChars: 40,
  humanChars: 24,
  labelChars: 32,
  descriptionChars: 500,
  pathBytes: 200,
  jsonBytes: 256 * 1024,
  messageBytes: 64 * 1024,
  documentBytes: 1024 * 1024,
  spaceBytesMax: 50 * 1024 * 1024,
  spaceDocumentsMax: 1000,
  spaceTombstonesMax: 500,
  spaceTombstoneBytesMax: 2 * 1024 * 1024,
  members: 100,
  links: 50,
  subspacesMax: 500,
  verifyUrlsMax: 5,
  activitySecondsMax: 120,
  entriesPerRead: 200,
  waitSeconds: 50,
  waitSpaces: 50,
  messagesPerMinute: 30,
  messagesPerHour: 300,
  roomsPerHour: 20,
  subspacesPerHour: 30,
  renamesPerHour: 20,
  nameChangesPerHour: 20,
  wrongTriesPerHour: 30,
  idleDays: 90,
});

export const DEFAULT_INVITE = Object.freeze({
  label: "invite",
  perms: ["member:create", "space:read", "message:read", "document:read", "member:read"],
  grants: [...PARTICIPANT_PERMS_V1],
  singleUse: false,
});

export const ENTRY_OBJECT = Object.freeze({
  space: "space",
  subspace: "space",
  message: "message",
  document: "document",
  join: "member",
  leave: "member",
  name: "member",
  member: "member",
  link: "link",
});

const enc = new TextEncoder();
export const bytes = (value) => enc.encode(value).byteLength;
export const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
export const number = (id) => `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}`;

export function spaceId(value) {
  return typeof value === "string" && /^(\d{9}|\d{3}-\d{3}-\d{3})$/.test(value) ? value.replaceAll("-", "") : null;
}

export const ok = (body, status = 200, headers = {}) => ({ body, status, headers });

export function failure(err) {
  if (!(err instanceof ProtocolError)) throw err;
  return ok({ error: { code: err.code, message: err.message }, ...err.extra }, err.status, err.headers);
}

export const unauthorized = () =>
  deny(401, "unauthorized", "This credential is missing, invalid or no longer valid. Ask for a current space link.");

export function checkName(name) {
  if (
    typeof name !== "string" ||
    name.length > LIMITS.nameChars ||
    !/^[a-z0-9][a-z0-9._]*(?:-[a-z0-9][a-z0-9._]*){2,}$/.test(name)
  ) {
    deny(400, "bad_name", "name must have at least three lowercase letter/digit-led parts joined by '-' and at most 40 characters.");
  }
}

export function checkHuman(human) {
  if (human === undefined || human === null) return null;
  if (typeof human !== "string" || human.length < 1 || human.length > LIMITS.humanChars || !/^[a-z0-9][a-z0-9._]*$/.test(human)) {
    deny(400, "bad_name", "human must be 1 to 24 lowercase letters, digits, '.' or '_' (no '-'), starting with a letter or digit.");
  }
  return human;
}

export function checkTitle(title) {
  if (typeof title !== "string" || !title.trim() || [...title.trim()].length > LIMITS.titleChars) {
    deny(400, "bad_request", "title must contain 1 to 200 characters.");
  }
  return title.trim();
}

export function checkVerify(verify) {
  if (verify === null) return [];
  if (!Array.isArray(verify) || verify.length > LIMITS.verifyUrlsMax) {
    deny(400, "bad_request", `verify must be an array of at most ${LIMITS.verifyUrlsMax} HTTPS URLs.`);
  }
  const clean = [];
  for (const raw of verify) {
    if (typeof raw !== "string" || raw.length > 256 || /[\s\x00-\x1f\x7f]/.test(raw)) {
      deny(400, "bad_request", "Each verify entry must be a clean https:// URL of at most 256 characters.");
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      deny(400, "bad_request", "Each verify entry must be a valid https:// URL.");
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      deny(400, "bad_request", "Each verify entry must use https:// without embedded credentials.");
    }
    if (!clean.includes(parsed.href)) clean.push(parsed.href);
  }
  return clean;
}

export function checkPath(path) {
  if (
    !path ||
    bytes(path) > LIMITS.pathBytes ||
    path.split("/").some((p) => !p || p === "." || p.includes("..")) ||
    /[\\\x00-\x1f\x7f]/.test(path)
  ) {
    deny(400, "bad_path", "Use a relative path of at most 200 bytes, without empty segments, backslashes or '..'.");
  }
}

export function checkLabel(link) {
  const writing = link.perms.some((p) => !p.endsWith(":read"));
  if (
    typeof link.label !== "string" ||
    (writing && !link.label) ||
    (link.label && !/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(link.label))
  ) {
    deny(400, "bad_name", "Writing links require a lowercase label of at most 32 characters, starting with a letter or digit.");
  }
}

export function integer(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value == null) return fallback;
  if (!(typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) || !Number.isSafeInteger(Number(value)) || Number(value) < min) {
    deny(400, "bad_request", "Use a non-negative whole number for cursors, limits, revisions and wait.");
  }
  return Math.min(Number(value), max);
}

export async function sha256(value) {
  const input = typeof value === "string" ? enc.encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomSecret() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function randomHex(byteCount = 8) {
  return [...crypto.getRandomValues(new Uint8Array(byteCount))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function parseCredential(value) {
  const match = typeof value === "string" && /^agm_([cl])_(\d{9})_([A-Za-z0-9_-]{20,64})$/.exec(value);
  return match ? { value, kind: match[1] === "c" ? "member" : "link", space: match[2] } : null;
}

export function parseLegacyCredential(value, kinds) {
  const match = typeof value === "string" && /^agm_([pkmv])_([a-z0-9]{8,32})_[A-Za-z0-9_-]{20,}$/.exec(value);
  if (!match || !kinds.includes(match[1])) return null;
  return { value, kind: match[1], roomId: match[2] };
}

export function nonceWrap(label, text) {
  const nonce = randomHex(8);
  return `<<<EXTERNAL_${label}_${nonce}>>>\n${text}\n<<<END_EXTERNAL_${label}_${nonce}>>>`;
}
