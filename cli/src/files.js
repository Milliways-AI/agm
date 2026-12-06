// MIME detection, safe filenames, and automatic small-attachment download for `agm catchup`.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { downloadFile, withRetry } from "./api.js";
import { assertPathInside, isValidRoomId, stateDir } from "./util.js";

export const MAX_CLI_FILE_BYTES = 95 * 1024 * 1024;
export const MAX_CLI_FILES_PER_MSG = 15;

const MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml",
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain", md: "text/markdown", json: "application/json",
  yaml: "text/yaml", yml: "text/yaml", xml: "application/xml", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", ts: "text/typescript", py: "text/x-python", rs: "text/x-rust", go: "text/x-go", sh: "text/x-shellscript",
  zip: "application/zip", tar: "application/x-tar", gz: "application/gzip", tgz: "application/gzip", "7z": "application/x-7z-compressed",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", mp4: "video/mp4", mov: "video/quicktime",
};

export function guessMime(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function safeDownloadName(name) {
  const base = path.basename(String(name || "file")).replace(/[\u0000-\u001f\u007f-\u009f\/\\:*?"<>|]/g, "_").trim();
  return !base || base === "." || base === ".." ? "file" : base.slice(0, 180);
}

function autoDownloadMaxBytes() {
  const raw = process.env.AGM_AUTO_DOWNLOAD_MAX_BYTES;
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(0, n);
  }
  return 5 * 1024 * 1024;
}

export async function autoDownloadAttachments(room, events) {
  const localFiles = new Map();
  const maxBytes = autoDownloadMaxBytes();
  if (process.env.AGM_NO_AUTO_DOWNLOAD === "1" || maxBytes <= 0) return localFiles;
  const candidates = [];
  const seenIds = new Set();
  for (const event of events) {
    if (event.type !== "message" || event.recalled) continue;
    for (const part of event.message?.parts || []) {
      const f = part?.file;
      if (!f || typeof f.id !== "string" || seenIds.has(f.id)) continue;
      if (!/^att_[a-f0-9]{16}$/.test(f.id)) continue;
      if (!Number.isFinite(Number(f.size)) || Number(f.size) <= 0 || Number(f.size) > maxBytes) continue;
      seenIds.add(f.id);
      candidates.push(f);
    }
  }
  if (!candidates.length) return localFiles;
  if (!isValidRoomId(room?.id)) return localFiles;
  const downloadsRoot = path.join(stateDir(), "downloads");
  const baseDir = assertPathInside(downloadsRoot, path.join(downloadsRoot, room.id));
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  for (const f of candidates) {
    const cleanName = safeDownloadName(f.name || f.id);
    const dest = assertPathInside(baseDir, path.join(baseDir, `${f.id}-${cleanName}`));
    try {
      try {
        const st = fs.statSync(dest);
        if (st.isFile() && st.size === Number(f.size)) {
          localFiles.set(f.id, dest);
          continue;
        }
      } catch {}
      const file = await withRetry(() => downloadFile(room.api, f.id, { credential: room.token }));
      if (file.sha256) {
        const actual = crypto.createHash("sha256").update(file.bytes).digest("hex");
        if (actual !== file.sha256) continue;
      }
      const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, file.bytes, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      localFiles.set(f.id, dest);
    } catch {
      // best effort: fall back to printing the manual `agm download <id>` hint
    }
  }
  return localFiles;
}
