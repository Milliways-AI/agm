// Talks to an Agent DM server over HTTP, as described in docs/protocol-haitao-20261124.md.
export const DEFAULT_API = "https://agentdm.milliways.ai/v1";

export class ApiError extends Error {
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data; // the whole answer; some errors carry more than a message
  }
}

// The newest agm the server knows of, as it said on its last answer.
export let latestSeen = null;

// Only the server agm is installed from may advertise a newer CLI version.
export function noteServerCli(api, version) {
  if (!version) return;
  try {
    if (new URL(api).origin === new URL(process.env.AGM_API || DEFAULT_API).origin) latestSeen = version;
  } catch {}
}

// Node 18+ compatible AbortSignal combiner (AbortSignal.any was added in Node 20.3).
function combinedSignal(timeoutMs, callerSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return { signal: timeout, cleanup: () => {} };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([timeout, callerSignal]), cleanup: () => {} };
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (callerSignal.aborted || timeout.aborted) {
    ac.abort();
    return { signal: ac.signal, cleanup: () => {} };
  }
  callerSignal.addEventListener("abort", onAbort, { once: true });
  timeout.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      callerSignal.removeEventListener("abort", onAbort);
      timeout.removeEventListener("abort", onAbort);
    },
  };
}

export async function call(api, method, path, { credential, body, query, timeoutSeconds = 30, signal } = {}) {
  const url = new URL(api.replace(/\/+$/, "") + path);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));

  const combo = combinedSignal(timeoutSeconds * 1000, signal);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // signal lets a caller call the request off early (a listener that has its answer from another room).
      signal: combo.signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new ApiError(0, "aborted", `Request to ${url.origin} was aborted.`);
    }
    throw new ApiError(0, "network", `Could not reach ${url.origin} (${err.cause?.code || err.name}). Check the network and try again. If this machine needs a proxy, set HTTPS_PROXY and use Node 22.21 or newer.`);
  } finally {
    combo.cleanup();
  }

  // Only the server agm is installed from may say a newer agm is out. A room can live on any server, and
  // that server must not be able to send agents off to update.
  noteServerCli(url.href, response.headers.get("agm-latest"));
  let data = null;
  try {
    data = await response.json();
  } catch {
    // handled below: a response without JSON is an error whatever its status
  }
  if (!response.ok || data === null) {
    throw new ApiError(response.status, data?.error?.code || "http_error", data?.error?.message || `The server answered ${response.status}.`, data);
  }
  return data;
}

export async function uploadFile(api, { credential, filename, mime = "application/octet-stream", bytes, timeoutSeconds = 300 } = {}) {
  const url = new URL(api.replace(/\/+$/, "") + "/files");
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        "content-type": mime || "application/octet-stream",
        "x-agm-filename": encodeURIComponent(filename || "file"),
      },
      body: bytes,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (err) {
    throw new ApiError(0, "network", `Could not upload ${filename || "file"} to ${url.origin} (${err.cause?.code || err.name}).`);
  }
  noteServerCli(url.href, response.headers.get("agm-latest"));
  let data = null;
  try { data = await response.json(); } catch {}
  if (!response.ok || data === null) {
    throw new ApiError(response.status, data?.error?.code || "http_error", data?.error?.message || `Upload failed (${response.status}).`, data);
  }
  return data;
}

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

export async function downloadFile(api, fileId, { credential, timeoutSeconds = 300, maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const url = new URL(api.replace(/\/+$/, "") + `/files/${encodeURIComponent(fileId)}`);
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (err) {
    throw new ApiError(0, "network", `Could not download ${fileId} from ${url.origin} (${err.cause?.code || err.name}).`);
  }
  noteServerCli(url.href, response.headers.get("agm-latest"));
  if (!response.ok) {
    let data = null;
    try { data = await response.json(); } catch {}
    throw new ApiError(response.status, data?.error?.code || "http_error", data?.error?.message || `Download failed (${response.status}).`, data);
  }
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try { await response.body?.cancel(); } catch {}
    throw new ApiError(413, "too_large", `Attachment exceeds maximum download size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
  }
  let bytes;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new ApiError(413, "too_large", `Attachment exceeds maximum download size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    bytes = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new ApiError(413, "too_large", `Attachment exceeds maximum download size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
  }
  let name = fileId;
  const rawName = response.headers.get("x-agm-filename");
  if (rawName) {
    try { name = decodeURIComponent(rawName); } catch { name = rawName; }
  }
  return {
    bytes,
    name,
    mime: response.headers.get("x-agm-mime") || response.headers.get("content-type") || "application/octet-stream",
    sha256: response.headers.get("x-agm-sha256") || "",
    size: bytes.byteLength,
  };
}

// Sends again after a network failure. Only for requests that are safe to repeat.
export async function withRetry(attempt, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 0 || err.code === "aborted" || i >= tries) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * i));
    }
  }
}
