// What a client does with one space, on top of api.js and state.js, shared by the CLI and the MCP server:
// reading the entry stream with strictly monotonic cursors, speaking with held-message drafts and idempotent
// retries, and reading/writing documents with optimistic-lock discipline.
import crypto from "node:crypto";
import path from "node:path";
import * as api from "./api.js";
import { ApiError } from "./api.js";
import { advance, changeSpace, getSpace, rememberDoc } from "./state.js";
import { has } from "./presets.js";
import { byMe } from "./entries.js";
import { shellQuote } from "./isolate.js";

export const viewKey = (types) => (types && types.length ? [...new Set(types)].sort().join(",") : null);

// Reads entries after the cursor and hands each page to deliver(entries, page). Only after deliver has returned
// does the cursor move, and only to the last seq of that page, never to head (spec C2.2). With types, the
// filtered view keeps its own cursor and the main one is left alone; with peek nothing moves.
export async function read(space, { wait = 0, peek = false, types = null, deliver, maxPages = 10, limit = 100, commit = advance } = {}) {
  const key = viewKey(types);
  let cursor = key ? space.views?.[key] || 0 : space.cursor || 0;
  let count = 0;
  let fromOthers = 0;
  let last = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await api.withRetry(() => api.entries(space, { after: cursor, limit, wait: page === 0 ? wait : 0, peek: peek || !!key, types: key ? key.split(",") : null }));
    last = data;
    if (data.entries.length) {
      await deliver?.(data.entries, data);
      count += data.entries.length;
      fromOthers += data.entries.filter((e) => !byMe(e, space.memberId)).length;
      cursor = data.entries[data.entries.length - 1].seq;
      if (!peek) commit(space.name, space.id, key, cursor);
      // Someone changed this agent's rights: remember them, so later commands know what it may do.
      const mine = data.entries.filter((e) => e.type === "member" && e.op === "update" && e.targetMemberId === space.memberId).at(-1);
      if (mine) changeSpace(space.name, space.id, (r) => (r.perms = mine.perms));
    }
    if (!data.hasMore) break;
  }
  // Reading by hand worked, so automatic reminders may ask about this space again.
  if (space.pollStopped) changeSpace(space.name, space.id, (r) => delete r.pollStopped);
  return { count, fromOthers, cursor, head: last?.head ?? 0, unread: last?.unread ?? 0, hasMore: !!last?.hasMore };
}

// Sends a text message. Returns { seq, unread } or, when others spoke after what this agent has read,
// { held: entries } with the message kept as the space's draft (spec C3.3). The same messageId is used on every
// network retry and when the draft is sent later (spec C3.1).
export async function say(space, { text, to, replyTo, force = false, draft = false } = {}) {
  let body;
  if (draft) {
    if (!space.draft) throw new Error("There is no held message to send.");
    body = { ...space.draft };
  } else {
    if (!String(text ?? "").trim()) throw new Error("Nothing to say.");
    body = { to: to && to.length ? to : "*", message: { messageId: crypto.randomUUID(), parts: [{ text: String(text) }] } };
    if (replyTo != null) body.replyTo = Number(replyTo);
  }
  delete body.seenSeq;
  // Tell the server how far we have read; it holds the message if others spoke since. Needs message:read.
  if (!force && has(space.perms, "message:read")) body.seenSeq = getSpace(space.name, space.id)?.cursor ?? space.cursor ?? 0;
  try {
    const data = await api.sendMessage(space, body);
    if (space.draft) changeSpace(space.name, space.id, (r) => delete r.draft);
    return { seq: data.seq, unread: data.unread || 0 };
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "held") throw err;
    changeSpace(space.name, space.id, (r) => (r.draft = body));
    return { held: err.data?.entries || [], hasMore: !!err.data?.hasMore };
  }
}

const TYPES = {
  ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain", ".json": "application/json", ".csv": "text/csv",
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "text/plain",
  ".py": "text/x-python", ".sh": "text/x-shellscript", ".yaml": "application/yaml", ".yml": "application/yaml", ".toml": "application/toml",
  ".xml": "application/xml", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
};
export const guessType = (name) => TYPES[path.extname(String(name)).toLowerCase()] || "application/octet-stream";

export const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

export class ConflictError extends Error {
  constructor(message, { status, code, current, known }) {
    super(message);
    this.status = status;
    this.code = code;
    this.current = current;
    this.known = known;
  }
}

// Writes a document. The condition is always the revision this agent last actually read or wrote (If-Match), or
// "must not exist yet" for a path it has never seen (If-None-Match: *). It never fetches the latest revision to
// overwrite it blindly; on 412 it stops and says to read, merge and retry (spec C3.2).
export async function putDoc(space, docName, content, { mediaType = guessType(docName), description } = {}) {
  const known = getSpace(space.name, space.id)?.docs?.[docName];
  const create = !known || known.deleted;
  try {
    const result = await api.putDocument(space, docName, content, { create, ifMatch: create ? undefined : known.rev, mediaType, description });
    rememberDoc(space.name, space.id, docName, result);
    return { ...result, created: result.status === 201, unchanged: !create && result.rev === known.rev };
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 412) throw err;
    const current = err.data?.current;
    const where = current ? ` It is now at rev ${current.rev}${current.author ? ` by ${current.author}` : ""}.` : "";
    const base = create ? "agm has not read this path before, but it already exists." : `You last read rev ${known.rev}.`;
    const next = has(space.perms, "document:read")
      ? ` Read it with: agm get ${shellQuote(docName)} -o <file>, merge your change into what you read, then put again (agm uses the revision you just read).`
      : " This credential cannot read documents, so it cannot merge safely: stop and ask whoever maintains the document.";
    throw new ConflictError(`Not written: the document changed since you last read it.${where} ${base}${next}`, { status: 412, code: err.code, current, known });
  }
}

// Reads a document as raw bytes and checks them against the server's SHA-256. Reading the latest revision makes
// it the base for the next put/rm.
export async function getDoc(space, docName, { rev } = {}) {
  const { bytes, meta } = await api.getDocument(space, docName, { rev });
  const actual = sha256(bytes);
  if (meta.sha256 && meta.sha256 !== actual) throw new Error(`The document arrived damaged (sha256 ${actual.slice(0, 12)}… instead of ${meta.sha256.slice(0, 12)}…). Try again.`);
  if (rev == null) rememberDoc(space.name, space.id, docName, { rev: meta.rev, sha256: actual });
  return { bytes, meta: { ...meta, sha256: actual } };
}

// Deletes a document, conditioned on the revision this agent last read or wrote. Never guesses one.
export async function rmDoc(space, docName) {
  const known = getSpace(space.name, space.id)?.docs?.[docName];
  if (!known || known.deleted) throw new Error(`agm has no revision of '${docName}' that you read or wrote. Read it first with: agm get ${shellQuote(docName)} -o <file>, check it is the one to delete, then agm rm ${shellQuote(docName)}.`);
  try {
    const result = await api.deleteDocument(space, docName, known.rev);
    rememberDoc(space.name, space.id, docName, { rev: result.rev, sha256: null, deleted: true });
    return result;
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 412) throw err;
    const current = err.data?.current;
    throw new ConflictError(`Not deleted: '${docName}' changed after rev ${known.rev}, the one you read${current ? ` (now rev ${current.rev})` : ""}. Read it again before deciding.`, { status: 412, code: err.code, current, known });
  }
}

// Answers from POST /v1/wait after which polling a space only hurts: a dead credential (every 401 counts toward the
// source lockout, spec S3.3/S4.3), or a space or feature the server has switched off (spec C4.2).
const STOPS = { 401: "the credential no longer works (space closed or expired, or this member was removed)", 451: "the server has made this space unavailable" };
export function stopReason(failure) {
  if (STOPS[failure.status]) return STOPS[failure.status];
  if (failure.status === 403 && failure.error?.code === "feature_disabled") return "the server has disabled this feature";
  return null;
}

// Unread summaries for many spaces with one POST /v1/wait per server (wait: 0): counts and senders, no text,
// nothing marked read (spec C6.1). spaces: space records. Returns { found: [{ space, record, unread, unreadFrom,
// head }], stopped: [{ record, status, code, reason }] }. A space whose answer means "stop asking" is marked
// pollStopped in local state and skipped from then on; stopped lists it once, so the human hears why. Reading it
// by hand (agm catchup) or recovering the member clears the mark. One unreachable server never hides the others.
export async function summaries(spaces) {
  const byApi = new Map();
  for (const record of spaces) {
    if (record.pollStopped) continue;
    if (!byApi.has(record.api)) byApi.set(record.api, []);
    byApi.get(record.api).push(record);
  }
  const found = [], stopped = [];
  let reached = !byApi.size, lastError;
  for (const [server, records] of byApi) {
    for (let i = 0; i < records.length; i += 50) {
      const chunk = records.slice(i, i + 50);
      let data;
      try {
        data = await api.waitSummary(server, chunk.map((r) => ({ space: r.id, credential: r.token, after: r.cursor || 0 })));
      } catch (err) {
        lastError = err;
        continue;
      }
      reached = true;
      const find = (space) => chunk.find((r) => r.id === String(space ?? "").replace(/-/g, ""));
      for (const item of data.spaces || []) {
        const record = find(item.space);
        if (record && item.unread > 0) found.push({ ...item, record });
      }
      for (const failure of data.failed || []) {
        const record = find(failure.space);
        const reason = record && stopReason(failure);
        if (!reason) continue;
        const mark = { status: failure.status, code: failure.error?.code ?? null, at: new Date().toISOString() };
        changeSpace(record.name, record.id, (r) => (r.pollStopped = mark));
        stopped.push({ record, ...mark, reason });
      }
    }
  }
  if (!reached) throw lastError;
  return { found, stopped };
}
