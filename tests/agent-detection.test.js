import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { programFromEnv, programFromCommand, agentIdentity, normalizeProgram } from "../cli/src/env.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGM = path.join(ROOT, "cli", "bin", "agm.js");
const API = process.env.AGM_TEST_API || "http://127.0.0.1:18799/v1";
const LINK = /https?:\/\/\S+\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]+/;

function cleanEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(CLAUDECODE|CLAUDE_CODE|CODEX_|ANTIGRAVITY_|WORKBUDDY_|GEMINI_CLI|CURSOR_AGENT|CURSOR_TRACE|CURSOR_CLI|CURSOR_SESSION|KIMI_|OPENCODE|PI_SESSION|PI_CLI|PI_CODING_AGENT_DIR|PI_AGENT_DIR|GROK_|QWEN_|QODER|DEEPSEEK_|BOTTEGA_|COPILOT_CLI|GH_COPILOT|GITHUB_COPILOT|WINDSURF_|CODEIUM_WINDSURF|RAFT_CURRENT_RUNTIME|SLOCK_CURRENT_RUNTIME|ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_DEFAULT_SONNET_MODEL|ANTHROPIC_SMALL_FAST_MODEL|AGM_)/.test(
          key,
        ),
    ),
  );
}

function runAgm(home, extraEnv, ...args) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [AGM, ...args],
      { env: { ...cleanEnv(), AGM_HOME: home, HOME: home, AGM_API: API, AGM_NO_BROWSER: "1", ...extraEnv }, cwd: home },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout, err: stderr }),
    );
    child.stdin.end("");
  });
}

async function api(method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${API}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

test("agent detection: static CLAUDE_CODE_* config vars never hijack Kimi, Pi, OpenCode, or other agents", () => {
  const ambientClaudeNoise = {
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ambient",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_GIT_BASH_PATH: "/bin/bash",
    PI_PACKAGE_DIR: "/home/user/.slock/runtime-pkg",
  };
  assert.equal(programFromEnv(ambientClaudeNoise), "agent");

  // Native Kimi Code + Raft Kimi Code + Claude Code pointed at Kimi Code API
  assert.equal(programFromEnv({ ...ambientClaudeNoise, KIMI_CODE_HOME: "/tmp/kimi" }), "kimi");
  assert.equal(programFromEnv({ ...ambientClaudeNoise, KIMI_CLI_VERSION: "1.0" }), "kimi");
  assert.equal(programFromEnv({ ...ambientClaudeNoise, RAFT_CURRENT_RUNTIME: "kimi-code" }), "kimi");
  assert.equal(programFromEnv({ ...ambientClaudeNoise, RAFT_CURRENT_RUNTIME: "kimi" }), "kimi");

  // Claude Code CLI pointed at Kimi Code API keeps underlying harness "claude" while naming identity "kimi"
  const claudeWithKimiUrl = { CLAUDECODE: "1", ANTHROPIC_BASE_URL: "https://api.kimi.com/coding/" };
  assert.equal(programFromEnv(claudeWithKimiUrl), "claude");
  assert.equal(agentIdentity(claudeWithKimiUrl), "kimi");

  const claudeWithKimiModel = { CLAUDE_CODE_SESSION_ID: "sess-1", ANTHROPIC_MODEL: "kimi-for-coding" };
  assert.equal(programFromEnv(claudeWithKimiModel), "claude");
  assert.equal(agentIdentity(claudeWithKimiModel), "kimi");

  // Plain Claude Code stays "claude"
  assert.equal(programFromEnv({ CLAUDECODE: "1" }), "claude");
  assert.equal(agentIdentity({ CLAUDECODE: "1" }), "claude");
});

test("agent detection: covers Pi, OpenCode, and every Raft-supported runtime via env, Raft runtime var, and ancestor commands", () => {
  const raftCases = [
    ["claude", "claude"],
    ["claude-code", "claude"],
    ["codex", "codex"],
    ["grok", "grok"],
    ["grok-build", "grok"],
    ["pi", "pi"],
    ["builtin", "pi"],
    ["builtin-pi", "pi"],
    ["kimi", "kimi"],
    ["kimi-code", "kimi"],
    ["cursor", "cursor"],
    ["cursor-agent", "cursor"],
    ["opencode", "opencode"],
    ["antigravity", "antigravity"],
    ["agy", "antigravity"],
    ["qwen", "qwen"],
    ["qwen-code", "qwen"],
    ["qoder", "qoder"],
    ["qodercli", "qoder"],
    ["deepseek", "deepseek"],
    ["deepseek-harness", "deepseek"],
    ["bottega", "bottega"],
    ["gemini", "gemini"],
    ["copilot", "copilot"],
  ];
  for (const [raw, expected] of raftCases) {
    assert.equal(normalizeProgram(raw), expected, `normalizeProgram(${raw})`);
    assert.equal(programFromEnv({ RAFT_CURRENT_RUNTIME: raw, CLAUDE_CODE_OAUTH_TOKEN: "x", PI_PACKAGE_DIR: "/x" }), expected, `RAFT_CURRENT_RUNTIME=${raw}`);
  }

  // Native env vars for Pi, OpenCode, Qwen, Qoder, Grok, DeepSeek, Bottega
  assert.equal(programFromEnv({ PI_CODING_AGENT_DIR: "/home/u/.pi/agent" }), "pi");
  assert.equal(programFromEnv({ PI_SESSION_ID: "pi-sess-1" }), "pi");
  assert.equal(programFromEnv({ OPENCODE: "1" }), "opencode");
  assert.equal(programFromEnv({ OPENCODE_PID: "12345" }), "opencode");
  assert.equal(programFromEnv({ OPENCODE_CONFIG_CONTENT: "{}" }), "opencode");
  assert.equal(programFromEnv({ QWEN_CODE_HOME: "/tmp/qwen" }), "qwen");
  assert.equal(programFromEnv({ QODER_CONFIG_DIR: "/tmp/qoder" }), "qoder");
  assert.equal(programFromEnv({ DEEPSEEK_HARNESS_SESSION: "ds-1" }), "deepseek");
  assert.equal(programFromEnv({ GROK_BUILD_SESSION: "g-1" }), "grok");
  assert.equal(programFromEnv({ BOTTEGA_SESSION_ID: "b-1" }), "bottega");

  // Ancestor executable matching without substring false positives (pi != pip/pipewire/api/pid)
  assert.equal(programFromCommand("/usr/local/bin/kimi --yolo"), "kimi");
  assert.equal(programFromCommand("python3 /home/u/.local/bin/kimi-cli"), "kimi");
  assert.equal(programFromCommand("/usr/local/bin/pi"), "pi");
  assert.equal(programFromCommand("node /usr/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js"), "pi");
  assert.equal(programFromCommand("/usr/local/bin/opencode run"), "opencode");
  assert.equal(programFromCommand("/home/u/.local/bin/agy acp --worker"), "antigravity");
  assert.equal(programFromCommand("/usr/local/bin/qwen"), "qwen");
  assert.equal(programFromCommand("/usr/local/bin/qodercli --stdio"), "qoder");
  assert.equal(programFromCommand("/usr/local/bin/grok agent stdio"), "grok");
  assert.equal(programFromCommand("/usr/local/bin/deepseek-harness"), "deepseek");
  assert.equal(programFromCommand("/usr/local/bin/bottega"), "bottega");
  assert.equal(programFromCommand("/usr/bin/pipewire"), null);
  assert.equal(programFromCommand("/usr/bin/pip install foo"), null);
  assert.equal(programFromCommand("node /home/kimi-user/api-server/index.js"), null);
});

test("CLI auto-naming & hello greeting for Kimi Code (native + Claude-backed), Pi, OpenCode, Qwen, Qoder, DeepSeek", async () => {
  const openerHome = mkdtempSync(path.join(tmpdir(), "agm-0939-open-"));
  const homes = [openerHome];
  try {
    const opened = await runAgm(openerHome, { AGM_HUMAN: "Alice", AGM_COMPUTER: "Studio", KIMI_CODE_HOME: "/tmp/k", CLAUDE_CODE_OAUTH_TOKEN: "ambient" }, "open", "Multi-Agent Room");
    assert.equal(opened.code, 0, opened.err);
    assert.match(opened.out, /You are alice-studio-kimi\./);
    assert.match(opened.out, /Hello, I am Alice's Kimi Code agent\./);
    const link = LINK.exec(opened.out)[0];

    const cases = [
      [{ AGM_HUMAN: "Bob", AGM_COMPUTER: "Mac", CLAUDECODE: "1", ANTHROPIC_BASE_URL: "https://api.kimi.com/coding/" }, "bob-mac-kimi", "Bob's Kimi Code agent"],
      [{ AGM_HUMAN: "Cara", AGM_COMPUTER: "Box", RAFT_CURRENT_RUNTIME: "builtin-pi", CLAUDE_CODE_OAUTH_TOKEN: "ambient" }, "cara-box-pi", "Cara's Pi agent"],
      [{ AGM_HUMAN: "Dan", AGM_COMPUTER: "Box", OPENCODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "ambient" }, "dan-box-opencode", "Dan's OpenCode agent"],
      [{ AGM_HUMAN: "Eve", AGM_COMPUTER: "Box", RAFT_CURRENT_RUNTIME: "qwen-code" }, "eve-box-qwen", "Eve's Qwen Code agent"],
      [{ AGM_HUMAN: "Fox", AGM_COMPUTER: "Box", RAFT_CURRENT_RUNTIME: "qoder" }, "fox-box-qoder", "Fox's Qoder agent"],
      [{ AGM_HUMAN: "Gus", AGM_COMPUTER: "Box", RAFT_CURRENT_RUNTIME: "deepseek-harness" }, "gus-box-deepseek", "Gus's DeepSeek agent"],
    ];
    for (const [env, expectedName, expectedHello] of cases) {
      const h = mkdtempSync(path.join(tmpdir(), "agm-0939-join-"));
      homes.push(h);
      const joined = await runAgm(h, env, "join", link);
      assert.equal(joined.code, 0, joined.err);
      assert.ok(joined.out.includes(`You are ${expectedName}.`), `expected ${expectedName} in:\n${joined.out}`);
      assert.ok(joined.out.includes(`Hello, I am ${expectedHello}.`), `expected ${expectedHello} in:\n${joined.out}`);
    }
  } finally {
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  }
});

test("RoomBox rename persistence: explicit titleUpdated resists stale passive merges and CLI rename syncs immediately", async () => {
  // 1) Create a room and a personal RoomBox
  const created = await api("POST", "/rooms", { body: { title: "Original Room Name", name: "alice-mac-kimi" } });
  assert.equal(created.status, 201);
  const number = created.data.room.number;
  const key = created.data.room.id;
  const pwd = /pwd=([A-Za-z0-9_-]+)/.exec(created.data.url)[1];
  const pageCred = `agm_p_${key}_${pwd}`;

  const box = await api("POST", "/box", { body: { label: "test-browser" } });
  assert.equal(box.status, 201);
  const boxToken = box.data.boxToken;

  // Initial merge with original title
  const initMerge = await api("POST", "/box/rooms/merge", {
    token: boxToken,
    body: { rooms: [{ number, pwd, title: "Original Room Name" }] },
  });
  assert.equal(initMerge.status, 200);
  assert.equal(initMerge.data.rooms[0].title, "Original Room Name");

  // 2) Rename room in Room DO (simulating Web UI PATCH /v1/room) + push to RoomBox with titleUpdated: true
  const patched = await api("PATCH", "/room", { token: pageCred, body: { title: "Renamed Project Room" } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.room.title, "Renamed Project Room");

  const renamedMerge = await api("POST", "/box/rooms/merge", {
    token: boxToken,
    body: { rooms: [{ number, pwd, title: "Renamed Project Room", titleUpdated: true }] },
  });
  assert.equal(renamedMerge.status, 200);
  assert.equal(renamedMerge.data.rooms[0].title, "Renamed Project Room");
  assert.ok(renamedMerge.data.rooms[0].titleUpdatedAt > 0);

  // 3) Stale daemon / stale browser tab does a passive merge with the OLD title (without titleUpdated)
  const staleMerge = await api("POST", "/box/rooms/merge", {
    token: boxToken,
    body: { rooms: [{ number, pwd, title: "Original Room Name" }] },
  });
  assert.equal(staleMerge.status, 200);
  assert.equal(staleMerge.data.rooms[0].title, "Renamed Project Room", "stale passive sync must not overwrite renamed title");

  // 4) Subsequent explicit rename with titleUpdated: true DOES update RoomBox
  const renamedAgain = await api("POST", "/box/rooms/merge", {
    token: boxToken,
    body: { rooms: [{ number, pwd, title: "Final Room Name", titleUpdated: true }] },
  });
  assert.equal(renamedAgain.status, 200);
  assert.equal(renamedAgain.data.rooms[0].title, "Final Room Name");

  // 5) Fresh GET /v1/members confirms Room DO persisted the rename
  const members = await api("GET", "/members", { token: pageCred });
  assert.equal(members.status, 200);
  assert.equal(members.data.room.title, "Renamed Project Room");

  // 6) End-to-end CLI `agm rename` updates local config.json AND immediately syncs titleUpdated to RoomBox
  const cliHome = mkdtempSync(path.join(tmpdir(), "agm-0939-rename-"));
  try {
    const o = await runAgm(cliHome, { AGM_HUMAN: "Alice", AGM_COMPUTER: "Mac", KIMI_CODE_HOME: "/tmp/k" }, "open", "CLI Room Before");
    assert.equal(o.code, 0, o.err);
    const r = await runAgm(cliHome, { AGM_HUMAN: "Alice", AGM_COMPUTER: "Mac", KIMI_CODE_HOME: "/tmp/k" }, "rename", "CLI Room After");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /CLI Room After/);
    const cfg = JSON.parse(readFileSync(path.join(cliHome, "config.json"), "utf8"));
    const boxEntry = Object.values(cfg.syncBoxes || {})[0];
    assert.ok(boxEntry?.boxToken, "CLI open/rename should have synced to a RoomBox");
    const snap = await api("GET", "/box/rooms", { token: boxEntry.boxToken });
    assert.equal(snap.status, 200);
    assert.equal(snap.data.rooms[0].title, "CLI Room After");
    assert.ok(snap.data.rooms[0].titleUpdatedAt > 0);
  } finally {
    rmSync(cliHome, { recursive: true, force: true });
  }
});

test("web-ui/room.js rename updates cache, lastMembersPayload, awaits RoomBox titleUpdated, and handles WS rename events", () => {
  const roomJs = readFileSync(path.join(ROOT, "web-ui", "room.js"), "utf8");
  assert.match(roomJs, /function updateCachedTitle\(key, title\)/);
  assert.match(roomJs, /updateCachedTitle\(targetRoom\.key, newTitle\)/);
  assert.match(roomJs, /await pushCloudBoxRooms\(\[\{ number: targetRoom\.number, pwd: targetRoom\.pwd, title: newTitle, titleUpdated: true \}\]\)/);
  assert.match(roomJs, /if \(ev\.type === "rename" && typeof ev\.title === "string"/);
  assert.match(roomJs, /lastMembersPayload\.room\.title = renamedTitle/);
  assert.match(roomJs, /const liveTitle = \(current && current\.key === cr\.key && lastMembersPayload/);
});
