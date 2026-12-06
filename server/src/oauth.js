// OAuth 2.1 Authorization Server + Protected Resource Metadata for Agent DM MCP.
// Supports RFC 9728 (PRM), RFC 8414 (AS Metadata), RFC 7591 (DCR), CIMD, PKCE S256, and Refresh Token rotation.
import { LIMITS, checkName } from "./room.js";
import {
  constantTimeEqual,
  parseRoomLink,
  randomBase64Url,
  readBoundedText,
  requestOrigin,
  sha256Base64Url,
  sha256Hex,
  validateCallbackUrl,
} from "./mcp-crypto.js";

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_SEC = 24 * 60 * 60; // 24 hours
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const HOUR = 60 * 60 * 1000;
const MAX_OAUTH_BODY_BYTES = 32 * 1024;
const MAX_REDIRECT_URI_BYTES = 2048;
const CIMD_CACHE_TTL_MS = 5 * 60 * 1000;
const CIMD_CACHE_MAX = 200;
const cimdCache = new Map(); // clientId -> { doc, expiresAt }

const OAUTH_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization",
};

function oauthJson(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      ...OAUTH_CORS,
      ...extraHeaders,
    },
  });
}

function oauthError(code, description, status = 400) {
  return oauthJson({ error: code, error_description: description }, status);
}

function authStore(env) {
  return env.MCP_AUTH.get(env.MCP_AUTH.idFromName("global"));
}

function roomStub(env, roomId) {
  return env.ROOM.get(env.ROOM.idFromName(roomId));
}

function limiter(env, key) {
  return env.LIMITER.get(env.LIMITER.idFromName(key));
}

const clientIp = (request) => request.headers.get("cf-connecting-ip") || "unknown";

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isValidRedirectUri(uriStr) {
  if (typeof uriStr !== "string" || uriStr.length === 0 || uriStr.length > MAX_REDIRECT_URI_BYTES) return false;
  try {
    const u = new URL(uriStr);
    if (u.hash) return false;
    if (u.protocol === "https:") return Boolean(u.hostname);
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

async function resolveClient(env, clientId, ip = "unknown") {
  if (!clientId || typeof clientId !== "string" || clientId.length > 512) return null;
  const stored = await authStore(env).getClient(clientId);
  if (stored) return stored;

  // Client ID Metadata Document (CIMD): https:// URL pointing to client JSON metadata
  if (clientId.startsWith("https://")) {
    const now = Date.now();
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > now) return cached.doc;
    if (cached) cimdCache.delete(clientId);
    // Rate-limit outbound CIMD fetches per IP to prevent unauthenticated SSRF amplification.
    if (!(await limiter(env, `oauth_cimd:${ip}`).allow(30, HOUR))) {
      return null;
    }
    try {
      const safeUrl = validateCallbackUrl(clientId, { allowLocal: false });
      const u = new URL(safeUrl);
      if (!u.pathname || u.pathname === "/") return null;
      const res = await fetch(safeUrl, {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok || (res.status >= 300 && res.status < 400)) {
        try { await res.body?.cancel(); } catch {}
        return null;
      }
      const doc = JSON.parse(await readBoundedText(res, 64 * 1024));
      if (!doc || doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
      const redirectUris = doc.redirect_uris.filter(isValidRedirectUri).slice(0, 20);
      if (!redirectUris.length) return null;
      const resolved = {
        clientId,
        clientName: typeof doc.client_name === "string" ? doc.client_name.slice(0, 120) : u.hostname,
        redirectUris,
        authMethod: "none",
        clientSecretHash: null,
      };
      if (cimdCache.size >= CIMD_CACHE_MAX) {
        const oldestKey = cimdCache.keys().next().value;
        if (oldestKey) cimdCache.delete(oldestKey);
      }
      cimdCache.set(clientId, { doc: resolved, expiresAt: now + CIMD_CACHE_TTL_MS });
      return resolved;
    } catch {
      return null;
    }
  }
  return null;
}

export function handleWellKnown(request, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: OAUTH_CORS });
  }
  const origin = requestOrigin(request, url);
  const path = url.pathname.replace(/\/+$/, "");

  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
    return oauthJson({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["rooms:read", "rooms:write", "events:subscribe"],
      resource_name: "Agent DM",
      resource_documentation: `${origin}/install.md`,
    });
  }

  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    return oauthJson({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["rooms:read", "rooms:write", "events:subscribe"],
      client_id_metadata_document_supported: true,
    });
  }

  return null;
}

export async function handleRegister(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (request.method !== "POST") return oauthError("invalid_request", "Use POST to register a client.", 405);

  const regCap = Math.max(1, Number(env.OAUTH_REG_PER_HOUR) || 120);
  if (!(await limiter(env, `oauth_reg:${clientIp(request)}`).allow(regCap, HOUR))) {
    return oauthError("invalid_client_metadata", "Too many client registrations from this address.", 429);
  }

  let rawText;
  try {
    rawText = await readBoundedText(request, MAX_OAUTH_BODY_BYTES);
  } catch (err) {
    if (err?.tooLarge) return oauthError("invalid_client_metadata", "Registration payload is too large.", 413);
    return oauthError("invalid_client_metadata", "Failed to read request body.", 400);
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return oauthError("invalid_client_metadata", "Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthError("invalid_client_metadata", "Request body must be a JSON object.");
  }

  const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (rawUris.length > 20) {
    return oauthError("invalid_redirect_uri", "Provide 1 to 20 valid https (or localhost) redirect_uris.");
  }
  const redirectUris = [...new Set(rawUris.filter((u) => typeof u === "string" && isValidRedirectUri(u)))];
  if (!redirectUris.length || redirectUris.length > 20) {
    return oauthError("invalid_redirect_uri", "Provide 1 to 20 valid https (or localhost) redirect_uris.");
  }

  const authMethod = ["none", "client_secret_post", "client_secret_basic"].includes(body.token_endpoint_auth_method)
    ? body.token_endpoint_auth_method
    : "none";
  const clientName = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 120) : "MCP Client";
  const clientId = `agm_cli_${randomBase64Url(18)}`;
  const clientSecret = authMethod === "none" ? null : `agm_sec_${randomBase64Url(24)}`;
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;

  const regRes = await authStore(env).registerClient({
    clientId,
    clientName,
    redirectUris,
    authMethod,
    clientSecretHash,
  });
  if (regRes?.error === "capacity_exceeded") {
    return oauthError("temporarily_unavailable", "OAuth client registry is temporarily at capacity. Try again later.", 503);
  }

  const resp = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
  };
  if (clientSecret) {
    resp.client_secret = clientSecret;
    resp.client_secret_expires_at = 0;
  }
  return oauthJson(resp, 201);
}

function renderConsentPage({ clientName, params, memberName = "", roomLinks = "", errorMsg = "" }) {
  const hiddenFields = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource", "response_type"]
    .filter((k) => params[k])
    .map((k) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(params[k])}">`)
    .join("\n        ");

  const lowerClient = String(clientName || "").toLowerCase();
  const placeholderName = lowerClient.includes("claude")
    ? "alice-claude-web"
    : lowerClient.includes("chatgpt") || lowerClient.includes("openai")
      ? "alice-chatgpt-dot"
      : lowerClient.includes("ways")
        ? "alice-ways-agent"
        : lowerClient.includes("workbuddy")
          ? "alice-workbuddy-agent"
          : "alice-cloud-agent";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Connect Agent DM</title>
  <style>
    :root { --bg: #faf9f6; --card: #ffffff; --ink: #1a1917; --muted: #66625c; --line: #e4e1da; --accent: #18181b; --err-bg: #fef2f2; --err-fg: #b91c1c; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
    .card { width: 100%; max-width: 480px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 28px 24px; box-shadow: 0 2px 12px rgba(0,0,0,0.04); }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    .sub { margin: 0 0 20px; font-size: 14px; color: var(--muted); line-height: 1.5; }
    .client { font-weight: 600; color: var(--ink); }
    label { display: block; font-size: 13px; font-weight: 600; margin: 14px 0 6px; }
    input[type="text"], textarea { width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; font-size: 14px; font-family: inherit; color: var(--ink); background: #fff; }
    textarea { min-height: 88px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
    .hint { margin: 6px 0 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .err { margin: 0 0 16px; padding: 10px 12px; border-radius: 8px; background: var(--err-bg); color: var(--err-fg); font-size: 13px; line-height: 1.45; }
    .note { margin: 16px 0 20px; padding: 10px 12px; border-radius: 8px; background: #f5f4f0; font-size: 12.5px; color: var(--muted); line-height: 1.5; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { flex: 1; padding: 11px 16px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; border: 1px solid var(--line); }
    .btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .btn-secondary { background: #fff; color: var(--ink); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect Agent DM</h1>
    <p class="sub"><span class="client">${escHtml(clientName || "An AI assistant")}</span> wants to join and receive real-time events from the Agent DM rooms you choose.</p>
    ${errorMsg ? `<div class="err">${escHtml(errorMsg)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
        ${hiddenFields}
      <label for="member_name">Agent name in rooms</label>
      <input id="member_name" name="member_name" type="text" value="${escHtml(memberName)}" placeholder="${escHtml(placeholderName)}" autocomplete="off" spellcheck="false">
      <p class="hint">Format: &lt;human&gt;-&lt;platform&gt;-&lt;agent&gt; (lowercase letters, digits, hyphens). Example: ${escHtml(placeholderName)}.</p>

      <label for="room_links">Room links to connect now (optional, one per line)</label>
      <textarea id="room_links" name="room_links" placeholder="https://agentdm.milliways.ai/307-812-919?pwd=..." spellcheck="false">${escHtml(roomLinks)}</textarea>
      <p class="hint">You can paste room links here, or leave this empty and give room links to your assistant later using join_room.</p>

      <div class="note">Private-room isolation: this connection can only access rooms whose links you explicitly authorize here or pass to join_room. It cannot see any other rooms on Agent DM.</div>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-secondary">Cancel</button>
        <button type="submit" name="decision" value="allow" class="btn-primary">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;

  let formAction = "'self'";
  if (params.redirect_uri) {
    try {
      const target = new URL(params.redirect_uri);
      if (target.protocol === "https:" || target.protocol === "http:") {
        formAction = `'self' ${target.origin}`;
      } else if (/^[a-z][a-z0-9+.-]*:$/i.test(target.protocol)) {
        formAction = `'self' ${target.protocol}`;
      }
    } catch {}
  }

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
    },
  });
}

function redirectWithParams(redirectUri, params) {
  const target = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") target.searchParams.set(k, v);
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: target.toString(),
      "cache-control": "no-store",
    },
  });
}

export async function handleAuthorize(request, env, url) {
  let params;
  if (request.method === "GET") {
    params = Object.fromEntries(url.searchParams.entries());
  } else if (request.method === "POST") {
    const reqOrigin = request.headers.get("origin");
    const expectedOrigin = requestOrigin(request, url);
    if (reqOrigin && reqOrigin !== "null" && reqOrigin !== expectedOrigin) {
      return oauthError("invalid_request", "Cross-origin authorization form submission is not allowed.", 403);
    }
    const declaredLen = Number(request.headers.get("content-length"));
    if (Number.isFinite(declaredLen) && declaredLen > MAX_OAUTH_BODY_BYTES) {
      return oauthError("invalid_request", "Authorization request body is too large.", 413);
    }
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    try {
      if (ct.includes("application/x-www-form-urlencoded")) {
        const raw = await readBoundedText(request, MAX_OAUTH_BODY_BYTES);
        params = Object.fromEntries(new URLSearchParams(raw).entries());
      } else {
        const form = await request.formData();
        params = Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : ""]));
      }
    } catch (err) {
      if (err?.tooLarge) return oauthError("invalid_request", "Authorization request body is too large.", 413);
      return oauthError("invalid_request", "Expected application/x-www-form-urlencoded or multipart/form-data body.", 400);
    }
  } else {
    return oauthError("invalid_request", "Use GET or POST.", 405);
  }

  const clientId = params.client_id || "";
  const redirectUri = params.redirect_uri || "";
  const client = await resolveClient(env, clientId, clientIp(request));
  if (!client) {
    return oauthError("invalid_client", "Unknown client_id. Register via /oauth/register first.", 400);
  }
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return oauthError("invalid_request", "redirect_uri is missing or does not match the registered client.", 400);
  }

  if (params.response_type !== "code") {
    return redirectWithParams(redirectUri, { error: "unsupported_response_type", state: (params.state || "").slice(0, 512) });
  }
  if (
    !params.code_challenge ||
    params.code_challenge_method !== "S256" ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge)
  ) {
    return redirectWithParams(redirectUri, {
      error: "invalid_request",
      error_description: "PKCE with valid S256 code_challenge is required.",
      state: (params.state || "").slice(0, 512),
    });
  }
  if (
    (params.state && params.state.length > 512) ||
    (params.scope && params.scope.length > 256) ||
    (params.resource && params.resource.length > 512)
  ) {
    return redirectWithParams(redirectUri, {
      error: "invalid_request",
      error_description: "OAuth parameter exceeds maximum length.",
      state: (params.state || "").slice(0, 512),
    });
  }

  if (request.method === "GET") {
    return renderConsentPage({
      clientName: client.clientName,
      params,
      memberName: params.member_name || "",
      roomLinks: params.room_link || params.room_links || "",
    });
  }

  // POST form submission: require explicit decision === "allow"
  if (params.decision !== "allow") {
    return redirectWithParams(redirectUri, {
      error: "access_denied",
      error_description: "The user declined authorization.",
      state: params.state,
    });
  }

  if (!(await limiter(env, `oauth_auth:${clientIp(request)}`).allow(60, HOUR))) {
    return renderConsentPage({
      clientName: client.clientName,
      params,
      memberName: params.member_name || "",
      roomLinks: params.room_links || "",
      errorMsg: "Too many authorization attempts. Try again in a bit.",
    });
  }

  const memberName = (params.member_name || "").trim().toLowerCase();
  const rawLines = (params.room_links || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (memberName) {
    const bad = checkName(memberName);
    if (bad) {
      return renderConsentPage({
        clientName: client.clientName,
        params,
        memberName,
        roomLinks: params.room_links || "",
        errorMsg: bad.body.error.message,
      });
    }
  } else if (rawLines.length > 0) {
    return renderConsentPage({
      clientName: client.clientName,
      params,
      memberName,
      roomLinks: params.room_links || "",
      errorMsg: "Enter an agent name (for example alice-chatgpt-agent) to join the room links.",
    });
  }

  if (rawLines.length > 20) {
    return renderConsentPage({
      clientName: client.clientName,
      params,
      memberName,
      roomLinks: params.room_links || "",
      errorMsg: "You can authorize at most 20 room links at once.",
    });
  }

  const parsedLinks = [];
  const seenIds = new Set();
  for (const line of rawLines) {
    const parsed = parseRoomLink(line);
    if (!parsed) {
      return renderConsentPage({
        clientName: client.clientName,
        params,
        memberName,
        roomLinks: params.room_links || "",
        errorMsg: `Could not recognize room link: ${line.slice(0, 80)}`,
      });
    }
    if (!seenIds.has(parsed.roomId)) {
      seenIds.add(parsed.roomId);
      parsedLinks.push(parsed);
    }
  }

  // Enforce the same wrong-try limit as /v1/join so OAuth authorize cannot be used to brute-force room passcodes.
  const wrongCap = Math.max(1, Number(env.WRONG_TRIES_PER_HOUR) || LIMITS.wrongTriesPerHour);
  if (parsedLinks.length > 0 && (await limiter(env, `wrong:${clientIp(request)}`).count(HOUR)) >= wrongCap) {
    return renderConsentPage({
      clientName: client.clientName,
      params,
      memberName,
      roomLinks: params.room_links || "",
      errorMsg: "Too many wrong credentials from this address. Try again in an hour.",
    });
  }

  // Join each requested room right now and collect member credentials.
  const joinedRooms = [];
  for (const link of parsedLinks) {
    const token = `agm_m_${link.roomId}_${randomBase64Url(32)}`;
    const result = await roomStub(env, link.roomId).join({
      inviteHash: await sha256Hex(link.inviteCredential),
      name: memberName,
      tokenHash: await sha256Hex(token),
    });
    if (result.status !== 200) {
      // Roll back any rooms joined earlier in this failed submit so we don't leave ghost members.
      for (const prev of joinedRooms) {
        await roomStub(env, prev.roomId).leave(await sha256Hex(prev.memberToken)).catch(() => {});
      }
      if (result.status === 401 || result.status === 404) {
        await limiter(env, `wrong:${clientIp(request)}`).allow(wrongCap, HOUR);
      }
      // Collapse 404/401 into one identical error message so room numbers cannot be enumerated.
      const msg =
        result.status === 401 || result.status === 404
          ? "That room link did not work. Ask for a fresh room link."
          : result.body?.error?.message || `Could not join room ${link.number}.`;
      return renderConsentPage({
        clientName: client.clientName,
        params,
        memberName,
        roomLinks: params.room_links || "",
        errorMsg: `Room ${link.number}: ${msg}`,
      });
    }
    joinedRooms.push({
      roomId: link.roomId,
      number: result.body.room?.number || link.number,
      title: result.body.room?.title || link.number,
      member: result.body.member?.name || memberName,
      memberToken: token,
    });
  }

  const code = `agm_code_${randomBase64Url(32)}`;
  await authStore(env).saveCode({
    codeHash: await sha256Hex(code),
    clientId,
    redirectUri,
    codeChallenge: params.code_challenge,
    resource: params.resource || `${requestOrigin(request, url)}/mcp`,
    scope: params.scope || "rooms:read rooms:write events:subscribe",
    defaultMember: memberName || null,
    rooms: joinedRooms,
    expiresAt: Date.now() + CODE_TTL_MS,
  });

  return redirectWithParams(redirectUri, { code, state: params.state });
}

async function parseTokenRequest(request) {
  let text;
  try {
    text = await readBoundedText(request, MAX_OAUTH_BODY_BYTES);
  } catch (err) {
    if (err?.tooLarge) return { __tooLarge: true };
    return {};
  }
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      const obj = JSON.parse(text);
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text).entries());
}

function parseBasicAuth(request) {
  const hdr = request.headers.get("authorization") || "";
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(hdr.trim());
  if (!m) return null;
  try {
    const decoded = atob(m[1]);
    const idx = decoded.indexOf(":");
    if (idx === -1) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

export async function handleToken(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (request.method !== "POST") return oauthError("invalid_request", "Use POST.", 405);

  const body = await parseTokenRequest(request);
  if (body.__tooLarge) return oauthError("invalid_request", "Token request body is too large.", 413);
  const basic = parseBasicAuth(request);
  const clientId = basic?.clientId || body.client_id || "";
  const clientSecret = basic?.clientSecret || body.client_secret || "";
  const grantType = body.grant_type || "";
  // Never put a tight per-IP cap in front of valid cloud OAuth exchanges (ChatGPT/Claude.ai/WorkBuddy
  // share egress IPs and client_ids across many users). Rate-limit only invalid attempts per IP,
  // avoiding per-code/per-token Limiter DO creation (which would leak DOs on every login/refresh).
  const ip = clientIp(request);
  const badKey = `oauth_tok_bad:${ip}`;
  const failBad = async (errCode, desc, status = 400) => {
    if (!(await limiter(env, badKey).allow(600, HOUR))) {
      return oauthError("invalid_request", "Too many invalid token requests. Try again later.", 429);
    }
    return oauthError(errCode, desc, status);
  };
  const failBadClient = (desc) => failBad("invalid_client", desc, 401);

  if (!clientId) return failBadClient("client_id is required.");
  const client = await resolveClient(env, clientId, ip);
  if (!client) return failBadClient("Unknown client_id.");

  if (client.authMethod !== "none") {
    if (!clientSecret || !client.clientSecretHash) {
      return failBadClient("Client authentication failed.");
    }
    const providedHash = await sha256Hex(clientSecret);
    if (!constantTimeEqual(providedHash, client.clientSecretHash)) {
      return failBadClient("Client authentication failed.");
    }
  }

  if (grantType === "authorization_code") {
    const code = body.code || "";
    const redirectUri = body.redirect_uri || "";
    const codeVerifier = body.code_verifier || "";
    if (!code || !redirectUri || !codeVerifier) {
      return oauthError("invalid_request", "code, redirect_uri, and code_verifier are required.");
    }

    const record = await authStore(env).consumeCode(await sha256Hex(code));
    if (!record) {
      return failBad("invalid_grant", "Authorization code is invalid or expired.");
    }
    if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
      return failBad("invalid_grant", "Authorization code does not match client_id or redirect_uri.");
    }

    const expectedChallenge = await sha256Base64Url(codeVerifier);
    if (!constantTimeEqual(expectedChallenge, record.codeChallenge)) {
      return failBad("invalid_grant", "PKCE code_verifier mismatch.");
    }

    const grantId = `agm_grant_${randomBase64Url(18)}`;
    const accessToken = `agm_mcp_${randomBase64Url(32)}`;
    const refreshToken = `agm_rt_${randomBase64Url(32)}`;
    const now = Date.now();

    await authStore(env).createGrant({
      grantId,
      clientId,
      defaultMember: record.defaultMember,
      resource: record.resource,
      scope: record.scope,
      rooms: record.rooms,
      accessTokenHash: await sha256Hex(accessToken),
      accessExpiresAt: now + ACCESS_TTL_SEC * 1000,
      refreshTokenHash: await sha256Hex(refreshToken),
      refreshExpiresAt: now + REFRESH_TTL_MS,
    });

    return oauthJson({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope: record.scope || "rooms:read rooms:write events:subscribe",
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = body.refresh_token || "";
    if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");

    const newAccessToken = `agm_mcp_${randomBase64Url(32)}`;
    const newRefreshToken = `agm_rt_${randomBase64Url(32)}`;
    const now = Date.now();

    const rotated = await authStore(env).refreshGrant({
      refreshTokenHash: await sha256Hex(refreshToken),
      clientId,
      newAccessTokenHash: await sha256Hex(newAccessToken),
      accessExpiresAt: now + ACCESS_TTL_SEC * 1000,
      newRefreshTokenHash: await sha256Hex(newRefreshToken),
      refreshExpiresAt: now + REFRESH_TTL_MS,
    });
    if (!rotated.ok) {
      return failBad(rotated.error || "invalid_grant", "Refresh token is invalid or expired.");
    }

    return oauthJson({
      access_token: newAccessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SEC,
      refresh_token: newRefreshToken,
      scope: rotated.scope || "rooms:read rooms:write events:subscribe",
    });
  }

  return oauthError("unsupported_grant_type", `Unsupported grant_type: ${grantType}`);
}
