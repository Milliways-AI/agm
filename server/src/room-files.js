// Chunked Durable Object SQLite attachment storage, streaming upload/download, and orphan/recall GC.
import { randomHex } from "./mcp-crypto.js";

export const FILE_CHUNK_BYTES = 512 * 1024;
export const FILE_ID_RE = /^att_[a-f0-9]{16}$/;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
const SAFE_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

function sanitizeFileName(raw) {
  let name = String(raw || "").trim();
  try { name = decodeURIComponent(name); } catch {}
  name = name.replace(/\\/g, "/").split("/").pop() || "";
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069"<>|:*?]/g, "").trim();
  if (!name || name === "." || name === "..") return "file";
  return name.slice(0, 180);
}

function sanitizeMime(raw) {
  const base = String(raw || "").split(";")[0].trim().toLowerCase();
  return MIME_RE.test(base) ? base : "application/octet-stream";
}

function contentDisposition(inline, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function sha256HexBytes(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function inflightUploadStats(room) {
  let bytesTotal = 0;
  for (const entry of room.inflightUploads.values()) bytesTotal += entry.bytes;
  return { count: room.inflightUploads.size, bytes: bytesTotal };
}

export function pruneOrphanAttachmentChunks(room) {
  const orphanIds = room.sql
    .exec("SELECT DISTINCT attachment_id FROM attachment_chunks WHERE attachment_id NOT IN (SELECT id FROM attachments) LIMIT 200")
    .toArray()
    .map((r) => r.attachment_id)
    .filter((id) => !room.inflightUploads.has(id));
  for (const orphanId of orphanIds) {
    room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", orphanId);
  }
}

export function deleteUnreferencedAttachments(room, seq, fileIds) {
  let deletedFiles = 0;
  for (const fileId of fileIds) {
    const candidates = room.sql
      .exec("SELECT parts FROM events WHERE type = 'message' AND seq != ? AND parts LIKE ?", seq, `%"file":{"id":"${fileId}"%`)
      .toArray();
    const stillUsed = candidates.some((c) => {
      try {
        const p = JSON.parse(c.parts || "[]");
        return Array.isArray(p) && p.some((part) => part?.file?.id === fileId);
      } catch {
        return false;
      }
    });
    if (!stillUsed) {
      room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", fileId);
      room.sql.exec("DELETE FROM attachments WHERE id = ?", fileId);
      deletedFiles++;
    }
  }
  return deletedFiles;
}

export async function handleFileUpload(room, request, LIMITS) {
  const tokenHash = request.headers.get("x-agm-token-hash") || "";
  const me = room.auth(tokenHash);
  if (!me) {
    return jsonRes({ error: { code: "unauthorized", message: "This credential is missing, wrong or no longer valid." } }, 401);
  }
  if (room.isEnded()) {
    return jsonRes({ error: { code: "room_ended", message: "This room has ended and is now read-only." } }, 410);
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > LIMITS.fileBytes) {
    return jsonRes({ error: { code: "too_large", message: `A file can be at most ${LIMITS.fileBytes / (1024 * 1024)} MB.` } }, 413);
  }
  const now = Date.now();
  const recent = room.one("SELECT COUNT(*) AS n FROM attachments WHERE author = ? AND created_at > ?", me.name, now - 60 * 60 * 1000).n;
  if (recent >= LIMITS.uploadsPerHour) {
    return jsonRes({ error: { code: "rate_limited", message: `At most ${LIMITS.uploadsPerHour} file uploads per hour per member.` } }, 429, { "retry-after": "3600" });
  }
  const totals = room.one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM attachments");
  const inflight = inflightUploadStats(room);
  if (totals.n + inflight.count >= LIMITS.filesPerRoom || totals.total + inflight.bytes >= LIMITS.roomFileBytes) {
    return jsonRes({ error: { code: "room_storage_full", message: `This room has reached its attachment storage limit (${LIMITS.filesPerRoom} files or ${LIMITS.roomFileBytes / (1024 * 1024 * 1024)} GB).` } }, 413);
  }
  if (!request.body) {
    return jsonRes({ error: { code: "empty_file", message: "File is empty." } }, 400);
  }
  const name = sanitizeFileName(request.headers.get("x-agm-filename"));
  const mime = sanitizeMime(request.headers.get("content-type"));
  const id = `att_${randomHex(8)}`;
  const inflightEntry = { bytes: 0 };
  room.inflightUploads.set(id, inflightEntry);

  // Stream incoming bytes into 512 KB SQLite BLOB chunks so Worker memory stays ~1-2 MB even for 95 MB uploads.
  const digestStream = typeof crypto.DigestStream === "function" ? new crypto.DigestStream("SHA-256") : null;
  const digestWriter = digestStream ? digestStream.getWriter() : null;
  const fallbackBufs = digestStream ? null : [];
  const reader = request.body.getReader();
  const stage = new Uint8Array(FILE_CHUNK_BYTES);
  let stageLen = 0;
  let totalBytes = 0;
  let chunkIdx = 0;

  const cleanup = () => {
    try { room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", id); } catch {}
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      totalBytes += value.byteLength;
      inflightEntry.bytes = totalBytes;
      if (totalBytes > LIMITS.fileBytes) {
        await reader.cancel().catch(() => {});
        if (digestWriter) await digestWriter.abort().catch(() => {});
        cleanup();
        return jsonRes({ error: { code: "too_large", message: `A file can be at most ${LIMITS.fileBytes / (1024 * 1024)} MB.` } }, 413);
      }
      const liveTotals = room.one("SELECT COALESCE(SUM(size), 0) AS total FROM attachments");
      if (liveTotals.total + inflightUploadStats(room).bytes > LIMITS.roomFileBytes) {
        await reader.cancel().catch(() => {});
        if (digestWriter) await digestWriter.abort().catch(() => {});
        cleanup();
        return jsonRes({ error: { code: "room_storage_full", message: `This room has reached its attachment storage limit (${LIMITS.roomFileBytes / (1024 * 1024 * 1024)} GB).` } }, 413);
      }
      if (digestWriter) await digestWriter.write(value);
      else fallbackBufs.push(value);

      let offset = 0;
      while (offset < value.byteLength) {
        const take = Math.min(FILE_CHUNK_BYTES - stageLen, value.byteLength - offset);
        stage.set(value.subarray(offset, offset + take), stageLen);
        stageLen += take;
        offset += take;
        if (stageLen === FILE_CHUNK_BYTES) {
          room.sql.exec("INSERT INTO attachment_chunks (attachment_id, idx, data) VALUES (?, ?, ?)", id, chunkIdx++, stage.slice(0, FILE_CHUNK_BYTES));
          stageLen = 0;
        }
      }
    }
    if (totalBytes === 0) {
      if (digestWriter) await digestWriter.abort().catch(() => {});
      cleanup();
      return jsonRes({ error: { code: "empty_file", message: "File is empty." } }, 400);
    }
    if (stageLen > 0) {
      room.sql.exec("INSERT INTO attachment_chunks (attachment_id, idx, data) VALUES (?, ?, ?)", id, chunkIdx++, stage.slice(0, stageLen));
    }
    let sha256;
    if (digestWriter) {
      await digestWriter.close();
      const digest = await digestStream.digest;
      sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    } else {
      const merged = new Uint8Array(totalBytes);
      let pos = 0;
      for (const b of fallbackBufs) { merged.set(b, pos); pos += b.byteLength; }
      sha256 = await sha256HexBytes(merged);
    }
    let commitErr = null;
    room.ctx.storage.transactionSync(() => {
      if (!room.auth(tokenHash)) {
        room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", id);
        commitErr = jsonRes({ error: { code: "unauthorized", message: "This credential is missing, wrong or no longer valid." } }, 401);
        return;
      }
      if (room.isEnded()) {
        room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", id);
        commitErr = jsonRes({ error: { code: "room_ended", message: "This room has ended and is now read-only." } }, 410);
        return;
      }
      const finalTotals = room.one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM attachments");
      if (finalTotals.n >= LIMITS.filesPerRoom || finalTotals.total + totalBytes > LIMITS.roomFileBytes) {
        room.sql.exec("DELETE FROM attachment_chunks WHERE attachment_id = ?", id);
        commitErr = jsonRes({ error: { code: "room_storage_full", message: `This room has reached its attachment storage limit (${LIMITS.filesPerRoom} files or ${LIMITS.roomFileBytes / (1024 * 1024 * 1024)} GB).` } }, 413);
        return;
      }
      room.sql.exec(
        "INSERT INTO attachments (id, author, name, mime, size, sha256, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        me.name,
        name,
        mime,
        totalBytes,
        sha256,
        chunkIdx,
        now,
      );
    });
    if (commitErr) return commitErr;
    room.touch();
    return jsonRes({ id, name, mime, size: totalBytes, sha256 }, 201);
  } catch (err) {
    cleanup();
    throw err;
  } finally {
    room.inflightUploads.delete(id);
  }
}

export function handleFileDownload(room, request, fileId) {
  const tokenHash = request.headers.get("x-agm-token-hash") || "";
  const me = room.auth(tokenHash, { allowViewer: true });
  if (!me) {
    return jsonRes({ error: { code: "unauthorized", message: "This credential is not valid." } }, 401);
  }
  if (!FILE_ID_RE.test(fileId)) {
    return jsonRes({ error: { code: "not_found", message: "Attachment not found." } }, 404);
  }
  const row = room.one("SELECT id, name, mime, size, sha256, chunks FROM attachments WHERE id = ?", fileId);
  if (!row) {
    return jsonRes({ error: { code: "not_found", message: "Attachment not found in this room." } }, 404);
  }
  const totalChunks = row.chunks;
  const sql = room.sql;
  let idx = 0;
  // Stream 512 KB chunks on demand so Worker memory stays < 1 MB even for 95 MB downloads.
  const stream = new ReadableStream({
    pull(controller) {
      if (idx >= totalChunks) {
        controller.close();
        return;
      }
      const c = sql.exec("SELECT data FROM attachment_chunks WHERE attachment_id = ? AND idx = ?", fileId, idx).toArray()[0];
      idx++;
      if (!c) {
        controller.error(new Error("Missing attachment chunk"));
        return;
      }
      controller.enqueue(c.data instanceof Uint8Array ? c.data : new Uint8Array(c.data));
    },
  });
  const inline = SAFE_INLINE_IMAGE_MIMES.has(row.mime);
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": row.mime,
      "content-length": String(row.size),
      "content-disposition": contentDisposition(inline, row.name),
      "x-agm-filename": encodeURIComponent(row.name),
      "x-agm-mime": row.mime,
      "x-agm-sha256": row.sha256,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, max-age=3600",
    },
  });
}
