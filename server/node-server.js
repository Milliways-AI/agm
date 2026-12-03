#!/usr/bin/env node
// Standalone Agent DM v1.0 (+ coexisting v0.9.8) HTTP server powered by Node's built-in node:sqlite.
// Usage:
//   node server/node-server.js --port 8787 --db ./data/agm.sqlite [--origin https://agm.example.com] [--no-anyone]
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { createNodeSqliteRuntime } from "./src/adapters/node-sqlite.js";
import { handleRequest } from "./src/core/router.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ASSETS_DIR = path.resolve(__dirname, "..", "web-ui");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function parseArgs(argv) {
  const cfg = {
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 8787),
    dbPath: process.env.AGM_DB || path.resolve(process.cwd(), "agm.sqlite"),
    publicOrigin: process.env.PUBLIC_ORIGIN || null,
    allowAnyone: process.env.ALLOW_ANYONE !== "0",
    assetsDir: process.env.ASSETS_DIR || DEFAULT_ASSETS_DIR,
    roomsPerHour: process.env.ROOMS_PER_HOUR ? Number(process.env.ROOMS_PER_HOUR) : undefined,
    subspacesPerHour: process.env.SUBSPACES_PER_HOUR ? Number(process.env.SUBSPACES_PER_HOUR) : undefined,
    wrongTriesPerHour: process.env.WRONG_TRIES_PER_HOUR ? Number(process.env.WRONG_TRIES_PER_HOUR) : undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--host" && argv[i + 1]) cfg.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) cfg.port = Number(argv[++i]);
    else if (a === "--db" && argv[i + 1]) cfg.dbPath = argv[++i];
    else if (a === "--origin" && argv[i + 1]) cfg.publicOrigin = argv[++i];
    else if (a === "--assets" && argv[i + 1]) cfg.assetsDir = argv[++i];
    else if (a === "--no-anyone") cfg.allowAnyone = false;
    else if (a === "--rooms-per-hour" && argv[i + 1]) cfg.roomsPerHour = Number(argv[++i]);
    else if (a === "--wrong-tries-per-hour" && argv[i + 1]) cfg.wrongTriesPerHour = Number(argv[++i]);
  }
  return cfg;
}

function makeAssetServer(assetsDir) {
  const root = path.resolve(assetsDir);
  return async function serveAsset(reqPath) {
    if (!fs.existsSync(root)) return null;
    const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    // Block hidden files, dotfiles, and path traversal.
    if (!rel || rel.split("/").some((seg) => !seg || seg.startsWith(".") || seg === "..")) return null;
    // Never serve official CLI tgz from standalone server unless explicitly placed.
    const candidates = [rel, `${rel}.html`];
    for (const cand of candidates) {
      const full = path.resolve(root, cand);
      if (!full.startsWith(root + path.sep)) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        const ext = path.extname(full).toLowerCase();
        const data = fs.readFileSync(full);
        return new Response(data, {
          status: 200,
          headers: {
            "content-type": MIME[ext] || "application/octet-stream",
            "x-content-type-options": "nosniff",
            "cache-control": "no-cache",
          },
        });
      } catch {
        /* try next candidate */
      }
    }
    return null;
  };
}

export function startNodeServer(cfg) {
  const runtime = createNodeSqliteRuntime({
    dbPath: cfg.dbPath,
    publicOrigin: cfg.publicOrigin,
    allowAnyone: cfg.allowAnyone,
    roomsPerHour: cfg.roomsPerHour,
    subspacesPerHour: cfg.subspacesPerHour,
    wrongTriesPerHour: cfg.wrongTriesPerHour,
    serveAsset: makeAssetServer(cfg.assetsDir),
  });

  const server = http.createServer(async (req, res) => {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.on("aborted", onAbort);
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    const internalBase = `http://127.0.0.1:${cfg.port}`;
    let fullUrl;
    try {
      fullUrl = new URL(req.url || "/", internalBase).href;
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "bad_request", message: "Malformed request URL." } }));
      return;
    }
    let webReq;
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      webReq = new Request(fullUrl, {
        method: req.method,
        headers,
        body: hasBody ? Readable.toWeb(req) : undefined,
        ...(hasBody ? { duplex: "half" } : {}),
        signal: ac.signal,
      });
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "bad_request", message: "Invalid request." } }));
      return;
    }

    const reqRuntime = Object.create(runtime);
    reqRuntime.remoteAddress = req.socket?.remoteAddress || "unknown";
    reqRuntime.rawPathname = (req.url || "/").split("?")[0];

    const started = Date.now();
    try {
      const webRes = await handleRequest(webReq, reqRuntime);
      if (res.writableEnded || res.destroyed) return;
      const outHeaders = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      res.writeHead(webRes.status, outHeaders);
      if (webRes.body) {
        const buf = Buffer.from(await webRes.arrayBuffer());
        res.end(buf);
      } else {
        res.end();
      }
      // Legacy invitation URLs can contain a passcode in the path itself.
      console.log(`${new Date().toISOString()} ${req.method} -> ${webRes.status} (${Date.now() - started}ms)`);
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "server_error", message: "Internal server error." } }));
      }
      console.error("Unhandled HTTP error:", err?.name || "Error");
    }
  });

  // Allow long-polling requests (up to 50s + margin) without premature Node socket timeouts.
  server.requestTimeout = 70_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 15_000;

  const hosts = String(cfg.host || "127.0.0.1")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  const servers = [];
  return Promise.all(
    hosts.map(
      (bindHost) =>
        new Promise((resolve, reject) => {
          const srv = http.createServer(server.listeners("request")[0]);
          srv.requestTimeout = 70_000;
          srv.keepAliveTimeout = 65_000;
          srv.headersTimeout = 15_000;
          srv.once("error", reject);
          srv.listen(cfg.port, bindHost, () => {
            const addr = srv.address();
            const boundPort = typeof addr === "object" && addr ? addr.port : cfg.port;
            console.log(
              `Agent DM portable node-sqlite server listening on http://${bindHost}:${boundPort} (db=${cfg.dbPath}, anyone=${cfg.allowAnyone})`,
            );
            servers.push(srv);
            resolve({ server: srv, runtime, port: boundPort });
          });
        }),
    ),
  ).then((results) => ({
    server: {
      close(cb) {
        let rem = servers.length;
        if (!rem) return cb?.();
        for (const s of servers) s.close(() => { if (--rem === 0) cb?.(); });
      },
    },
    runtime,
    port: results[0].port,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cfg = parseArgs(process.argv.slice(2));
  const { server, runtime } = await startNodeServer(cfg);
  const shutdown = () => {
    server.close(() => {
      runtime.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
