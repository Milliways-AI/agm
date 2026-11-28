// An Agent DM v1.0 HTTP client (docs/protocol-v1.0-spec.md, chapter 2). It knows the wire format only; what to
// remember between calls lives in state.js and session.js.
export const DEFAULT_API = "https://agentdm.milliways.ai/v1";

export class ApiError extends Error {
  constructor(status, code, message, data, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data; // the whole error body: 409 held carries entries, 412 may carry current
    this.headers = headers;
  }
}

// The newest agm the server knows of, as it said on its last answer.
export let latestSeen = null;

const base = (api) => api.replace(/\/+$/, "");
export const spacePath = (id, rest = "") => `/spaces/${String(id).replace(/-/g, "")}${rest}`;
// Each path segment is percent-encoded on its own, so "notes/plan v2.md" stays two segments.
export const docPath = (id, docName) => spacePath(id, `/documents/${String(docName).split("/").map(encodeURIComponent).join("/")}`);

// One request. JSON bodies by default; `raw` sends bytes as they are and `binary` returns the answer as bytes.
// Returns { status, data, headers, bytes }.
export async function request(api, method, path, { credential, body, raw, query, headers = {}, binary = false, timeoutSeconds = 30 } = {}) {
  const url = new URL(base(api) + path);
  for (const [key, value] of Object.entries(query || {})) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (err) {
    throw new ApiError(0, "network", `Could not reach ${url.origin} (${err.cause?.code || err.name}). Check the network and try again. If this machine needs a proxy, set HTTPS_PROXY and use Node 22.21 or newer.`);
  }
  latestSeen = response.headers.get("agm-latest") || latestSeen;
  if (response.status === 304) return { status: 304, data: null, headers: response.headers, bytes: null };
  const bytes = Buffer.from(await response.arrayBuffer());
  const isJson = (response.headers.get("content-type") || "").includes("application/json");
  let data = null;
  if (isJson || !response.ok) {
    try {
      data = JSON.parse(bytes.toString("utf8"));
    } catch {
      // handled below
    }
  }
  if (!response.ok || (!binary && data === null)) {
    const retry = response.headers.get("retry-after");
    const fallback = `The server answered ${response.status}.${retry ? ` Retry after ${retry}s.` : ""}`;
    throw new ApiError(response.status, data?.error?.code || "http_error", data?.error?.message || fallback, data, response.headers);
  }
  return { status: response.status, data, headers: response.headers, bytes: binary ? bytes : null };
}

// The usual JSON call: returns the parsed body.
export async function call(api, method, path, options) {
  return (await request(api, method, path, options)).data;
}

// Sends again after a network failure (no answer at all). Only for requests that are safe to repeat: reads, and
// messages, whose fixed messageId makes the server answer a repeat with the first seq (spec C3.1).
export async function withRetry(attempt, tries = 3, delayMs = 1000) {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 0 || i >= tries) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs * i));
    }
  }
}

// ---- endpoints --------------------------------------------------------------------------------------------

export const info = (api) => call(api, "GET", "/info", { timeoutSeconds: 10 });
export const createSpace = (api, body) => call(api, "POST", "/spaces", { body });
export const getSpace = (s) => call(s.api, "GET", spacePath(s.id), { credential: s.token });
export const patchSpace = (s, body) => call(s.api, "PATCH", spacePath(s.id), { credential: s.token, body });
export const deleteSpace = (s) => call(s.api, "DELETE", spacePath(s.id), { credential: s.token });

export const entries = (s, { after = 0, limit = 100, wait, peek, types } = {}) =>
  call(s.api, "GET", spacePath(s.id, "/entries"), {
    credential: s.token,
    query: { after, limit, wait: wait || undefined, peek: peek ? 1 : undefined, types: types ? types.join(",") : undefined },
    timeoutSeconds: (wait || 0) + 30,
  });

// The body must already carry its messageId, so every retry repeats the same one.
export const sendMessage = (s, body) => withRetry(() => call(s.api, "POST", spacePath(s.id, "/messages"), { credential: s.token, body }));

export const members = (s) => call(s.api, "GET", spacePath(s.id, "/members"), { credential: s.token });
// credential: the link (agm_l_) being redeemed. body {name} for an invitation, {} for a recovery link.
export const joinSpace = (api, id, credential, body) => call(api, "POST", spacePath(id, "/members"), { credential, body });
export const renameSelf = (s, name) => call(s.api, "PATCH", spacePath(s.id, "/members/me"), { credential: s.token, body: { name } });
export const leaveSpace = (s) => call(s.api, "DELETE", spacePath(s.id, "/members/me"), { credential: s.token });
export const patchMember = (s, memberId, perms) => call(s.api, "PATCH", spacePath(s.id, `/members/${memberId}`), { credential: s.token, body: { perms } });
export const removeMember = (s, memberId) => call(s.api, "DELETE", spacePath(s.id, `/members/${memberId}`), { credential: s.token });

export const links = (s) => call(s.api, "GET", spacePath(s.id, "/links"), { credential: s.token });
export const createLink = (s, body) => call(s.api, "POST", spacePath(s.id, "/links"), { credential: s.token, body });
export const patchLink = (s, linkId, body) => call(s.api, "PATCH", spacePath(s.id, `/links/${linkId}`), { credential: s.token, body });
export const revokeLink = (s, linkId) => call(s.api, "DELETE", spacePath(s.id, `/links/${linkId}`), { credential: s.token });

export const listDocuments = (s, prefix) => call(s.api, "GET", spacePath(s.id, "/documents"), { credential: s.token, query: { prefix: prefix || undefined } });

const docHeaders = (headers) => ({
  etag: headers.get("etag"),
  rev: Number(/^(?:W\/)?"(\d+)"$/.exec(headers.get("etag") || "")?.[1]) || null,
  seq: Number(headers.get("agm-seq")) || null,
  author: headers.get("agm-author"),
  sha256: headers.get("agm-sha256"),
  description: (() => {
    try {
      return decodeURIComponent(headers.get("agm-description") || "");
    } catch {
      return headers.get("agm-description") || "";
    }
  })(),
  mediaType: (headers.get("content-type") || "application/octet-stream").split(";")[0].trim(),
});

// Raw bytes of a document (latest, or rev). Returns { bytes, meta }.
export async function getDocument(s, name, { rev } = {}) {
  const r = await withRetry(() => request(s.api, "GET", docPath(s.id, name), { credential: s.token, query: { rev }, binary: true }));
  return { bytes: r.bytes, meta: { path: name, ...docHeaders(r.headers) } };
}

// Writes a new revision. Exactly one condition: ifMatch (a revision number this client last read or wrote) or
// create (If-None-Match: *). description is optional; undefined keeps the previous one (spec 2.3 (3)).
export async function putDocument(s, name, content, { ifMatch, create, mediaType = "application/octet-stream", description } = {}) {
  const headers = { "content-type": mediaType };
  if (create) headers["if-none-match"] = "*";
  else if (ifMatch != null) headers["if-match"] = `"${ifMatch}"`;
  if (description !== undefined) headers["agm-description"] = encodeURIComponent(description);
  const r = await request(s.api, "PUT", docPath(s.id, name), { credential: s.token, raw: content, headers });
  return { ...r.data, status: r.status };
}

export async function deleteDocument(s, name, ifMatch) {
  const r = await request(s.api, "DELETE", docPath(s.id, name), { credential: s.token, headers: { "if-match": `"${ifMatch}"` } });
  return r.data;
}

// One POST /v1/wait (wait: 0) over many spaces: unread summaries only, never message text, never marks read.
// items: [{ space, credential, after }]. Returns { spaces, failed }.
export const waitSummary = (api, items) => call(api, "POST", "/wait", { body: { wait: 0, spaces: items }, timeoutSeconds: 10 });
