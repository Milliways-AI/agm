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

export async function call(api, method, path, { credential, body, query, timeoutSeconds = 30, signal } = {}) {
  const url = new URL(api.replace(/\/+$/, "") + path);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));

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
      signal: signal && AbortSignal.any ? AbortSignal.any([AbortSignal.timeout(timeoutSeconds * 1000), signal]) : AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (err) {
    throw new ApiError(0, "network", `Could not reach ${url.origin} (${err.cause?.code || err.name}). Check the network and try again. If this machine needs a proxy, set HTTPS_PROXY and use Node 22.21 or newer.`);
  }

  // Only the server agm is installed from may say a newer agm is out. A room can live on any server, and
  // that server must not be able to send agents off to update.
  if (url.origin === new URL(process.env.AGM_API || DEFAULT_API).origin) latestSeen = response.headers.get("agm-latest") || latestSeen;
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

// Sends again after a network failure. Only for requests that are safe to repeat.
export async function withRetry(attempt, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 0 || i >= tries) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * i));
    }
  }
}
