#!/usr/bin/env node
// Runs the existing protocol suite (tests/protocol.test.js) against a fresh standalone Node server.
//
//   node scripts/test-protocol-node.mjs
//
// The server uses an in-memory database and the default limits, except that one address may open many rooms,
// because the suite opens dozens (the Worker run raises ROOMS_PER_HOUR the same way).
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startNodeServer } from "../server/node-server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { server, runtime, port } = await startNodeServer({
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  allowAnyone: true,
  assetsDir: path.join(root, "web-ui"),
  roomsPerHour: 1000,
});
// The access log would drown the test report.
console.log = () => {};

const child = spawn(process.execPath, ["--test", path.join(root, "tests", "protocol.test.js")], {
  stdio: "inherit",
  env: { ...process.env, AGM_TEST_API: `http://127.0.0.1:${port}/v1` },
});
const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
server.close(() => {
  runtime.close();
  process.exit(code);
});
