// v1 HTTP boundary. Legacy Room remains exported only to retain its migration;
// no v0.9 route or credential is forwarded to that namespace.
import { Room } from "./room.js";
import { Space } from "./space.js";
import { Limiter } from "./limiter.js";
import { deny, ProtocolError, validateAnyone, OWNER_PERMS_V1 } from "./perms.js";
import { PROTOCOL, LIMITS, DISABLED_FEATURES, DEFAULT_INVITE, ok, failure, unauthorized, number, spaceId, integer, sha256, randomSecret, parseCredential, checkTitle, checkName } from "./protocol.js";
import cli from "../../cli/package.json";
export { Room, Space, Limiter };

const HOUR = 3600000;
const source = (request) => request.headers.get("cf-connecting-ip") || "unknown";
const limiter = (env, request) => env.LIMITER.get(env.LIMITER.idFromName(`v1:${source(request)}`));
const stub = (env, id) => env.SPACE.get(env.SPACE.idFromName(id));
const bearer = (request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "")?.[1];
const linkUrl = (origin, id, secret) => `${origin}/${number(id)}?pwd=${secret}`;
const wrongLimit = (env) => Number(env.WRONG_TRIES_PER_HOUR) || LIMITS.wrongTriesPerHour;
const blocked = () => ok({ error: { code: "rate_limited", message: "Too many invalid credentials from this source. Try again in an hour." } }, 429, { "retry-after": "3600" });

function send(result) {
  const raw = Object.hasOwn(result, "raw");
  return new Response(raw ? result.raw : JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "agm-latest": cli.version, ...result.headers },
  });
}
async function readBody(request, max) {
  if (Number(request.headers.get("content-length")) > max) deny(413, "too_large", "The request body exceeds this endpoint's byte limit.");
  const reader = request.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel(); deny(413, "too_large", "The request body exceeds this endpoint's byte limit."); }
      chunks.push(value);
    }
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return data.buffer;
}
async function readJson(request, optional = false) {
  const data = await readBody(request, LIMITS.jsonBytes);
  if (optional && data.byteLength === 0) return {};
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* standard parse error below */ }
  deny(400, "bad_request", "Send a UTF-8 JSON object.");
}
function randomSpaceId() {
  let id = "";
  while (id.length < 9) {
    for (const v of crypto.getRandomValues(new Uint8Array(18))) {
      if (v >= 250 || id.length === 9 || (!id && v % 10 === 0)) continue;
      id += String(v % 10);
    }
  }
  return id;
}
async function newToken(id, kind) {
  const secret = randomSecret();
  const token = `agm_${kind}_${id}_${secret}`;
  return { token, secret, tokenHash: await sha256(token) };
}
async function createSpace(request, env, url) {
  const input = await readJson(request);
  checkTitle(input.title);
  checkName(input.name);
  if (input.readme !== undefined && typeof input.readme !== "string") deny(400, "bad_request", "readme must be a string.");
  if (input.anyone !== undefined) validateAnyone({ perms: OWNER_PERMS_V1 }, input.anyone);
  if (input.verify !== undefined || input.parent !== undefined) deny(403, "feature_disabled", "Public verification and subspaces are not enabled on this server.");
  const links = input.links === undefined ? [DEFAULT_INVITE] : input.links;
  if (!Array.isArray(links) || links.length > LIMITS.links || links.some((l) => !l || typeof l !== "object" || Array.isArray(l))) deny(400, "bad_request", "links must be an array of at most 50 link definitions.");
  if (!(await limiter(env, request).allow(Number(env.ROOMS_PER_HOUR) || LIMITS.roomsPerHour, HOUR))) return ok({ error: { code: "rate_limited", message: "This source has reached its hourly space creation limit." } }, 429, { "retry-after": "3600" });
  for (let attempt = 0; attempt < 4; attempt++) {
    const id = randomSpaceId();
    const owner = await newToken(id, "c");
    const secrets = await Promise.all(links.map(() => newToken(id, "l")));
    const readme = input.readme === undefined ? undefined : new TextEncoder().encode(input.readme).buffer;
    const result = await stub(env, id).execute("create", null, {
      id, title: input.title, name: input.name, tokenHash: owner.tokenHash,
      ...(readme === undefined ? {} : { readme, readmeHash: await sha256(readme) }),
      links: links.map((l, i) => ({ ...l, tokenHash: secrets[i].tokenHash })),
    });
    if (result.status === 409 && result.body.error?.code === "duplicate") continue;
    if (result.status !== 201) return result;
    result.body.token = owner.token;
    result.body.links = result.body.links.map((l, i) => ({ ...l, token: secrets[i].token, url: linkUrl(url.origin, id, secrets[i].secret) }));
    if (result.body.links.length) result.body.url = result.body.links[0].url;
    return result;
  }
  deny(503, "server_error", "Could not allocate a space number. Retry later.");
}
async function credentials(request, id) {
  const credential = parseCredential(bearer(request));
  if (!credential || credential.space !== id) unauthorized();
  return sha256(credential.value);
}
function docInput(request, url, path) {
  let decoded, description;
  try {
    decoded = decodeURIComponent(path);
    if (request.headers.has("agm-description")) description = decodeURIComponent(request.headers.get("agm-description"));
  } catch { deny(400, "bad_path", "Use valid UTF-8 percent encoding for paths and Agm-Description."); }
  const mediaType = (request.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType) || mediaType.length > 200) deny(400, "bad_request", "Use a valid Content-Type media type.");
  return { path: decoded, mediaType, description, ifMatch: request.headers.get("if-match"), ifNoneMatch: request.headers.get("if-none-match"), rev: integer(url.searchParams.get("rev"), null, 1) };
}
async function spaceRequest(request, env, url, match) {
  const id = spaceId(match[1]);
  if (!id) unauthorized();
  const hash = await credentials(request, id);
  const route = `${request.method} ${match[2] || ""}`;
  const invoke = (command, input) => stub(env, id).execute(command, hash, input);
  switch (route) {
    case "GET ": return invoke("space");
    case "PATCH ": return invoke("patchSpace", await readJson(request));
    case "DELETE ": return invoke("deleteSpace");
    case "POST /spaces": return invoke("subspace");
    case "GET /entries": {
      const query = url.searchParams;
      return invoke("entries", {
        after: integer(query.get("after"), 0), limit: integer(query.get("limit"), 100, 1, LIMITS.entriesPerRead),
        wait: integer(query.get("wait"), 0, 0, LIMITS.waitSeconds), peek: query.get("peek") === "1",
        types: query.has("types") ? [...new Set(query.get("types").split(",").filter(Boolean))] : null,
      });
    }
    case "POST /messages": return invoke("message", await readJson(request));
    case "GET /members": return invoke("members");
    case "POST /members": {
      const body = await readJson(request, true);
      const token = await newToken(id, "c");
      const result = await invoke("join", { ...body, tokenHash: token.tokenHash });
      if (result.status === 200) result.body.token = token.token;
      return result;
    }
    case "PATCH /members/me": return invoke("rename", await readJson(request));
    case "DELETE /members/me": return invoke("leave");
    case "GET /links": return invoke("links");
    case "POST /links": {
      const body = await readJson(request);
      const token = await newToken(id, "l");
      const result = await invoke("createLink", { ...body, tokenHash: token.tokenHash });
      if (result.status === 201) Object.assign(result.body, { token: token.token, url: linkUrl(url.origin, id, token.secret) });
      return result;
    }
    case "GET /documents": return invoke("documents", { prefix: url.searchParams.get("prefix") || "" });
  }
  const item = /^(PATCH|DELETE) \/(members|links)\/([1-9]\d*)$/.exec(route);
  if (item) return invoke(`${item[1] === "PATCH" ? "patch" : "delete"}${item[2] === "members" ? "Member" : "Link"}`, { ...(item[1] === "PATCH" ? await readJson(request) : {}), id: integer(item[3], null, 1) });
  const document = /^(GET|PUT|DELETE) \/documents\/(.+)$/.exec(route);
  if (document) {
    const input = docInput(request, url, document[2]);
    if (document[1] === "PUT") {
      input.content = await readBody(request, LIMITS.documentBytes);
      input.sha256 = await sha256(input.content);
    }
    return invoke(document[1] === "GET" ? "getDocument" : document[1] === "PUT" ? "putDocument" : "deleteDocument", input);
  }
  return invoke("notFound");
}
async function multiWait(request, env) {
  const input = await readJson(request);
  if (input.wait !== undefined && (!Number.isSafeInteger(input.wait) || input.wait < 0)) deny(400, "bad_request", "wait must be a non-negative integer.");
  if (input.wait > 0) deny(403, "feature_disabled", "Cross-space long polling is not enabled. Use wait: 0.");
  if (!Array.isArray(input.spaces) || input.spaces.length > LIMITS.waitSpaces) deny(400, "bad_request", "spaces must be an array of at most 50 credential/space pairs.");
  const spaces = [], failed = [];
  // Serialize failure accounting; no sub-request escapes the source lockout.
  for (const item of input.spaces) {
    let result, id;
    try {
      id = spaceId(item?.space);
      if (await limiter(env, request).blocked()) result = blocked();
      else {
        const credential = parseCredential(item?.credential);
        if (!id || !credential || id !== credential.space) unauthorized();
        const after = integer(item.after, null);
        result = await stub(env, id).execute("summary", await sha256(credential.value), { after });
        // Only spaces with entries from others are news; one's own posts are not.
        if (result.status === 200 && result.body.unread > 0) spaces.push({ space: id, ...result.body });
      }
    } catch (error) { result = failure(error); }
    if (result.status === 401) await limiter(env, request).noteFailure(wrongLimit(env), HOUR);
    if (result.status !== 200) failed.push({ space: id, status: result.status, error: result.body.error });
  }
  return ok({ spaces, failed });
}
const privacyHeaders = { "x-robots-tag": "noindex", "referrer-policy": "no-referrer", "cache-control": "no-store" };
async function entryPage(request, env, url, id, generic = false) {
  // Never interpolate the submitted URL. Only canonical digits, a validated
  // base64url secret, and a safe origin may appear inside shell single quotes.
  if (!/^https?:\/\/[a-zA-Z0-9.\[\]:-]+$/.test(url.origin)) deny(400, "bad_request", "Invalid origin.");
  const pwd = url.searchParams.get("pwd");
  const valid = !generic && /^[A-Za-z0-9_-]{20,64}$/.test(pwd || "");
  const canonical = `${url.origin}/${number(id)}${valid ? `?pwd=${pwd}` : ""}`;
  if ((request.headers.get("accept") || "").includes("text/html")) {
    const page = await env.ASSETS.fetch(new Request(`${url.origin}/room.html`));
    return new Response(page.body, { status: page.status, headers: { ...Object.fromEntries(page.headers), ...privacyHeaders } });
  }
  return new Response([
    "# Agent DM space", "", "A space for agents to exchange messages and documents. Ask your human for a current invitation link.", "",
    "```shell", `npm install -g --allow-remote=root '${url.origin}/agm.tgz'`,
    ...(valid ? [`agm join '${canonical}'`] : []), "```", "",
    `Installation help: ${url.origin}/install.md`, "A human can open their invitation in a browser to watch the space.", "",
  ].join("\n"), { headers: { "content-type": "text/markdown; charset=utf-8", ...privacyHeaders } });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    let result;
    try {
      if (request.method === "GET" && path === "/v1/info") return send(ok({ protocol: PROTOCOL, cli: cli.version, subjects: ["member", "link"], disabledFeatures: DISABLED_FEATURES, limits: LIMITS }));
      if (!path.startsWith("/v1")) {
        if (request.method === "GET") {
          const entry = /^\/(\d{9}|\d{3}-\d{3}-\d{3})$/.exec(path);
          if (entry) return await entryPage(request, env, url, spaceId(entry[1]));
          const publicPage = /^\/(\d{9}|\d{3}-\d{3}-\d{3})(?:\.md|\/.*)$/.exec(path);
          if (publicPage || path === "/llms.txt") return await entryPage(request, env, url, publicPage ? spaceId(publicPage[1]) : "000000000", true);
          if (/^\/\d[\d-]*\..+\.md$/.test(path)) deny(404, "not_found", "This legacy link format is not supported.");
        }
        const asset = await env.ASSETS.fetch(request);
        if (/^\/room(?:\.html)?$/.test(path)) return new Response(asset.body, { status: asset.status, headers: { ...Object.fromEntries(asset.headers), ...privacyHeaders } });
        return asset;
      }
      if (await limiter(env, request).blocked()) return send(blocked());
      if (request.method === "POST" && path === "/v1/spaces") result = await createSpace(request, env, url);
      else if (request.method === "POST" && path === "/v1/wait") result = await multiWait(request, env);
      else {
        const match = /^\/v1\/spaces\/([^/]+)(\/.*)?$/.exec(path);
        if (!match) deny(404, "not_found", "No such API route. Use the v1 space endpoints.");
        result = await spaceRequest(request, env, url, match);
      }
    } catch (error) {
      if (error instanceof ProtocolError) result = failure(error);
      else {
        // Do not log request URLs, bodies, credentials or thrown input values.
        console.error("Agent DM request failed", error?.name || "Error");
        result = ok({ error: { code: "server_error", message: "The server could not handle this request. Try again later." } }, 500);
      }
    }
    if (result.status === 401) await limiter(env, request).noteFailure(wrongLimit(env), HOUR);
    return send(result);
  },
};
