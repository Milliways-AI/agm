// Pure Web Crypto + validation helpers for Agent DM OAuth 2.1 and MCP Events.
// Uses only standard Web APIs (crypto.subtle, URL, TextEncoder) so it runs in both Cloudflare Workers and Node 22+.

const enc = new TextEncoder();

function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function requestOrigin(request, url) {
  const host = request.headers.get("host");
  if (host && /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
    return `${url.protocol}//${host}`;
  }
  return url.origin;
}

export function randomBase64Url(byteCount = 32) {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export function randomHex(byteCount = 16) {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(text)));
  return toBase64Url(new Uint8Array(digest));
}

export function constantTimeEqual(a, b) {
  const ba = enc.encode(String(a));
  const bb = enc.encode(String(b));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function normRoomId(id) {
  return String(id || "").trim().replace(/-/g, "");
}

// Standard Webhooks signing secret: whsec_<base64 of 24..64 bytes>
export function generateWhsec(byteCount = 32) {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return `whsec_${toBase64(buf)}`;
}

export function decodeWhsec(secret) {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const raw = secret.slice("whsec_".length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  try {
    const key = fromBase64(raw);
    if (key.length < 24 || key.length > 64) return null;
    return key;
  } catch {
    return null;
  }
}

export async function signStandardWebhook(secret, webhookId, timestampSec, bodyStr) {
  const rawKey = decodeWhsec(secret);
  if (!rawKey) throw new Error("Invalid whsec_ signing secret");
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${webhookId}.${timestampSec}.${bodyStr}`));
  return `v1,${toBase64(new Uint8Array(sig))}`;
}

function isIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, part) => (acc << 8) | Number(part), 0) >>> 0;
}

function inCidr4(ip, base, bits) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

function isPublicLiteralIp(host) {
  let ip = String(host || "").trim().toLowerCase();
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (isIpv4(mapped)) ip = mapped;
  }
  if (isIpv4(ip)) {
    const blocked = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.88.99.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    return !blocked.some(([base, bits]) => inCidr4(ip, base, bits));
  }
  if (ip.includes(":")) {
    if (ip === "::" || ip === "::1") return false;
    if (/^(fc|fd|fe[89ab]|ff)/.test(ip)) return false;
    if (ip.startsWith("2001:db8:") || ip.startsWith("2002:")) return false;
    return /^[23][0-9a-f]{3}:/.test(ip);
  }
  return null; // not an IP literal
}

export function validateCallbackUrl(urlStr, { allowLocal = false } = {}) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw Object.assign(new Error("Invalid callback URL"), { code: -32015, reason: "invalid_url" });
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw Object.assign(new Error("Callback URL must not contain credentials or fragment"), { code: -32015, reason: "invalid_url" });
  }
  if (!allowLocal && parsed.protocol !== "https:") {
    throw Object.assign(new Error("Callback URL must use https"), { code: -32015, reason: "https_required" });
  }
  if (allowLocal && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw Object.assign(new Error("Invalid callback protocol"), { code: -32015, reason: "invalid_url" });
  }
  if (!parsed.hostname) {
    throw Object.assign(new Error("Callback URL missing host"), { code: -32015, reason: "invalid_url" });
  }
  if (allowLocal) return parsed.toString();

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw Object.assign(new Error("Callback host is not a public address"), { code: -32015, reason: "non_public_address" });
  }
  const literalCheck = isPublicLiteralIp(host);
  if (literalCheck === false) {
    throw Object.assign(new Error("Callback IP is not a public address"), { code: -32015, reason: "non_public_address" });
  }
  return parsed.toString();
}

// Read up to maxBytes from a Fetch Response body and cancel any remainder to prevent OOM.
export async function readBoundedText(res, maxBytes = 64 * 1024) {
  if (!res?.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { tooLarge: true });
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

const PASSCODE_RE = /^[A-Za-z0-9_-]{20,64}$/;

// Parses an Agent DM room link (https://host/307-812-919?pwd=...), .md link, or raw agm_p_ credential.
export function parseRoomLink(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;

  // Direct agm_p_<roomId>_<passcode>
  const credMatch = /^agm_p_(\d{9}|[a-z]{10})_([A-Za-z0-9_-]{20,64})$/.exec(text);
  if (credMatch) {
    const roomId = credMatch[1];
    const passcode = credMatch[2];
    const number = /^\d/.test(roomId) ? `${roomId.slice(0, 3)}-${roomId.slice(3, 6)}-${roomId.slice(6)}` : `${roomId.slice(0, 3)}-${roomId.slice(3, 7)}-${roomId.slice(7)}`;
    return { roomId, number, passcode, inviteCredential: `agm_p_${roomId}_${passcode}` };
  }

  // Extract first URL if pasted inside a sentence
  const urlMatch = text.match(/https?:\/\/[^\s'"<>]+/);
  if (!urlMatch) return null;
  let parsed;
  try {
    parsed = new URL(urlMatch[0]);
  } catch {
    return null;
  }

  const p = parsed.pathname.replace(/\/+$/, "");
  // /307-812-919 or /307-812-919.md with ?pwd=...
  const std = /^\/(\d{3}-\d{3}-\d{3}|[a-z]{3}-[a-z]{4}-[a-z]{3})(?:\.md)?$/.exec(p);
  if (std) {
    const pwd = parsed.searchParams.get("pwd") || "";
    if (!PASSCODE_RE.test(pwd)) return null;
    const number = std[1];
    const roomId = normRoomId(number);
    return { roomId, number, passcode: pwd, inviteCredential: `agm_p_${roomId}_${pwd}` };
  }

  // /307-812-919.<passcode>.md
  const doc = /^\/(\d{3}-\d{3}-\d{3}|[a-z]{3}-[a-z]{4}-[a-z]{3})\.([A-Za-z0-9_-]{20,64})\.md$/.exec(p);
  if (doc) {
    const number = doc[1];
    const pwd = doc[2];
    const roomId = normRoomId(number);
    return { roomId, number, passcode: pwd, inviteCredential: `agm_p_${roomId}_${pwd}` };
  }

  return null;
}
