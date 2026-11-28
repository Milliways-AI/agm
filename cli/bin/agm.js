#!/usr/bin/env node
// CLI launch policy; commands and protocol state are shared with the MCP transport.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import * as api from "../core/api.js";
import { ApiError, DEFAULT_API } from "../core/api.js";
import { HELP, parseArgs, commands } from "../src/commands.js";

// Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set at startup (Node 22.21+ / 24.5+).
// People behind a proxy would otherwise only see a timeout, so start again with it switched on.
function restartBehindProxy() {
  const env = process.env;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy || env.NODE_USE_ENV_PROXY) return;
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
  if (!supported) return;
  const args = ["--disable-warning=UNDICI-EHPA", ...process.argv.slice(1)];
  const child = spawnSync(process.execPath, args, { stdio: "inherit", env: { ...env, NODE_USE_ENV_PROXY: "1" } });
  process.exit(child.status ?? 1);
}

async function main() {
  const [name, ...rest] = process.argv.slice(2);
  if (!name || name === "help" || rest.includes("--help") || rest.includes("-h") || name === "--help" || name === "-h") return console.log(HELP);
  if (name === "--version" || name === "-v") {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return console.log(pkg.version);
  }
  const command = commands[name];
  if (!command) throw new Error(`Unknown command "${name}". Run agm help.`);
  // An agm that is behind says so after it has done its work, with the one command that updates it.
  if (!["hook", "daemon", "doctor"].includes(name)) {
    process.on("exit", () => {
      const newer = (a, b) => a.split(".").map(Number).reduce((r, n, i) => r || n - (Number(b.split(".")[i]) || 0), 0) > 0;
      try {
        const own = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
        if (api.latestSeen && /^\d+\.\d+\.\d+$/.test(api.latestSeen) && newer(api.latestSeen, own)) {
          console.log(`\nThis agm (${own}) is out of date; ${api.latestSeen} is out. Update it now: npm install -g --allow-remote=root '${new URL(process.env.AGM_API || DEFAULT_API).origin}/agm.tgz'`);
        }
      } catch {
        // never let this note break a command
      }
    });
  }
  if (name === "hook") {
    // Never let a reminder break a session: whatever goes wrong, stay silent and succeed.
    try {
      restartBehindProxy();
      await command(parseArgs(rest));
    } catch {}
    return;
  }
  restartBehindProxy();
  await command(parseArgs(rest));
}

main().catch((err) => {
  const code = err?.code && typeof err.code === "string" ? ` (${err.status ? `${err.status} ` : ""}${err.code})` : "";
  let text = `agm: ${err.message}${code}`;
  if (err instanceof ApiError && (err.code === "feature_disabled" || err.status === 451)) text += "\nThis server does not offer that here. Do not retry it automatically; tell your human what you tried.";
  console.error(text);
  process.exit(1);
});
