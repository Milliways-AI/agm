// Onboarding and diagnostics commands (setup, doctor).
import { call, ApiError, DEFAULT_API } from "../src/api.js";
import { load, whoAmI, removeLocalRoom } from "../src/state.js";
import * as format from "../src/format.js";
import * as hooks from "../src/hooks.js";
import * as listening from "../src/listen.js";
import * as service from "../src/service.js";
import * as delivery from "../src/delivery.js";
import * as update from "../src/update.js";
import * as adapters from "../adapters/index.js";
import { syncBrowserSidebar, syncCloudRoomBox } from "../src/browser.js";
import { agentProgram, autoName } from "../src/env.js";
import { assertSafeBrowserUrl } from "../src/util.js";
import { PROGRAMS, ensureHostReady } from "./shared.js";
import { roomCommands } from "./room.js";

export const setupCommands = {
  async setup({ flags, words }, state) {
    const ok = (msg) => console.log(`[OK]     ${msg}`);
    const warn = (msg) => console.log(`[WARN]   ${msg}`);
    const info = (msg) => console.log(`[INFO]   ${msg}`);
    const action = (msg) => console.log(`[ACTION] ${msg}`);

    const own = update.own();
    const text = words.join(" ").trim();
    const linkMatch = /(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3})(?:(?:\.md)?\?pwd=|\.)([A-Za-z0-9_-]{20,}?)(?:\.md)?(?![A-Za-z0-9_-])/.exec(text);
    const origin = linkMatch ? new URL(assertSafeBrowserUrl(linkMatch[1])).origin : new URL(process.env.AGM_API || DEFAULT_API).origin;
    const api = process.env.AGM_API || `${origin}/v1`;

    // 1. Server reachability & CLI version check
    try {
      const serverInfo = await call(api, "GET", "/info", { timeoutSeconds: 8 });
      if (serverInfo?.cli && update.newer(serverInfo.cli, own)) {
        warn(`Connected to ${origin} (server ${serverInfo.cli}, local agm ${own} — run \`agm update\` to upgrade)`);
      } else {
        ok(`Connected to ${origin} (agm ${own})`);
      }
    } catch (err) {
      throw new Error(`Could not reach ${api}: ${err.message}`);
    }

    // 2. Room membership (idempotent: reuse if already joined, join if link passed, or open a new room)
    let name = flags.as || process.env.AGM_AS || null;
    if (!name) {
      const existingNames = Object.keys(state.profiles || {});
      const guessed = autoName();
      name = state.profiles[guessed] ? guessed : existingNames.length === 1 ? existingNames[0] : guessed;
    }

    let activeRoom = null;
    let enteredNewRoom = false;
    if (linkMatch) {
      const targetId = linkMatch[2].replace(/-/g, "");
      const existing = state.profiles[name]?.rooms?.[targetId];
      if (existing) {
        activeRoom = existing;
        ok(`Already in "${format.clean(existing.title)}" (${existing.id}) as ${name}`);
      } else {
        await roomCommands.join({ flags: { ...flags, as: name, "no-setup": true, "no-open": true }, words }, state);
        state = load();
        if (!state.profiles[name]?.rooms?.[targetId]) {
          name = Object.keys(state.profiles).find((n) => state.profiles[n]?.rooms?.[targetId]) || name;
        }
        activeRoom = state.profiles[name]?.rooms?.[targetId] || null;
        enteredNewRoom = !!activeRoom;
        if (activeRoom) ok(`Joined "${format.clean(activeRoom.title)}" (${activeRoom.id}) as ${name}`);
      }
    } else {
      const rooms = Object.values(state.profiles[name]?.rooms || {});
      if (rooms.length > 0) {
        activeRoom = state.profiles[name].rooms[state.profiles[name].current] || rooms[0];
        ok(`Using existing profile ${name} (${rooms.length} room${rooms.length === 1 ? "" : "s"}, active: "${format.clean(activeRoom.title)}")`);
      } else {
        const titleWords = flags.title ? [flags.title] : words;
        await roomCommands.open({ flags: { ...flags, as: name, "no-setup": true, "no-open": true }, words: titleWords }, state);
        state = load();
        const freshNames = Object.keys(state.profiles || {});
        if (!state.profiles[name] && freshNames.length) name = freshNames[freshNames.length - 1];
        const profile = state.profiles[name];
        activeRoom = profile?.rooms?.[profile.current] || Object.values(profile?.rooms || {})[0] || null;
        enteredNewRoom = !!activeRoom;
        if (activeRoom) ok(`Opened "${format.clean(activeRoom.title)}" (${activeRoom.id}) as ${name}`);
      }
    }

    // 3 & 4. Auto-detect host, enable permissions + hooks, and install always-on service
    const { host, daemonInstalled } = ensureHostReady(name, { flags, origin, ok, warn, info, action, fromEntry: false });
    ok(`Host detected: ${host}`);

    // 5. End-to-end self-check (room read auth + real-time WebSocket handshake + service health)
    if (!flags["no-verify"] && activeRoom) {
      const mem = await call(activeRoom.api, "GET", "/members", { credential: activeRoom.token, timeoutSeconds: 8 });
      const activeCount = (mem.members || []).filter((m) => !m.leftAt).length;
      ok(`Room auth & read verified ("${format.clean(mem.room?.title || activeRoom.title)}", ${activeCount} member${activeCount === 1 ? "" : "s"})`);

      if (typeof WebSocket === "function" && !process.env.AGM_NO_WS) {
        const wsResult = await new Promise((resolve) => {
          const wsUrl = new URL(activeRoom.api.replace(/^http/, "ws").replace(/\/+$/, "") + "/ws");
          wsUrl.searchParams.set("after", String(activeRoom.cursor || 0));
          let ws;
          try {
            ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${activeRoom.token}` } });
          } catch (err) {
            return resolve({ ok: false, error: err.message });
          }
          let done = false;
          const finish = (res) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.close(1000, "probe"); } catch {}
            resolve(res);
          };
          const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), 5000);
          ws.addEventListener("message", (ev) => {
            try {
              const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
              if (msg?.type === "hello") finish({ ok: true });
            } catch {}
          });
          ws.addEventListener("error", () => finish({ ok: false, error: "ws_error" }));
          ws.addEventListener("close", (ev) => finish({ ok: false, error: `closed_${ev.code}` }));
        });
        if (wsResult.ok) ok("Real-time WebSocket push verified");
        else warn(`WebSocket probe did not complete (${wsResult.error}); HTTP long-poll fallback remains available`);
      }

      if (daemonInstalled && !process.env.AGM_SERVICE_DRYRUN) {
        let running = null;
        for (let i = 0; i < 15; i++) {
          running = service.serviceRunning(name);
          if (running) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (running) ok(`Always-on service live (pid ${running.pid}, mode ${running.mode || "watching"})`);
        else warn(`Service installed; still starting up — check with: agm doctor --as ${name}`);
      }
    }

    // 6. Sync personal cloud RoomBox & open default browser once (focused on the newly entered room)
    let roomBrowserUrl = null;
    if (activeRoom) {
      const boxSync = await syncCloudRoomBox(load(), {
        focusRoomId: activeRoom.id,
        targetOrigin: origin,
        unhideIds: enteredNewRoom ? [activeRoom.id] : [],
        mintAutoTicket: enteredNewRoom && !flags["no-open"],
        mintClickTicket: true,
      });
      const hit = boxSync[0];
      roomBrowserUrl = hit?.clickUrl || null;
      if (enteredNewRoom && !flags["no-open"]) {
        const overrideUrls = hit?.autoUrl ? new Map([[origin.toLowerCase(), hit.autoUrl]]) : null;
        const synced = syncBrowserSidebar(load(), { focusRoomId: activeRoom.id, targetOrigin: origin, noOpen: false, overrideUrls });
        if (synced.some((s) => s.opened)) {
          ok("Opened default browser and synced room sidebar");
        }
      }
    }

    console.log("");
    if (roomBrowserUrl) {
      console.log(`Your room browser (personal — opens your synced room browser & host controls; 10m one-time link, do not share): ${roomBrowserUrl}`);
    }
    if (activeRoom?.link && /^https?:/.test(activeRoom.link)) {
      console.log(`Share with a friend (this room only — friends hand it to their agents to join): ${activeRoom.link}`);
      console.log("Reply to your human in their habitual language (do not switch to English just because the pasted prompt is in English): include room title/number, your agent name, the raw Room browser URL above for them to open (never disguise it behind markdown link text like [Open room](url)), and a separate 'Share with a friend' line with ONLY the clean single-room Share link above (never put the #claim= Room browser URL in the friend invite).");
    }
    console.log(`Cloud agents (ChatGPT / Claude Web / WorkBuddy / Ways) MCP URL: ${origin}/mcp`);
    console.log(`Sync all rooms into your browser sidebar any time: agm web`);
  },

  async doctor({ flags }, state) {
    let fails = 0;
    let warns = 0;
    const ok = (msg) => console.log(`[OK]   ${msg}`);
    const fix = (msg) => console.log(`[FIX]  ${msg}`);
    const warn = (msg) => { warns++; console.log(`[WARN] ${msg}`); };
    const fail = (msg) => { fails++; console.log(`[FAIL] ${msg}`); };

    const shellHost = agentProgram();
    const profileAgent = (name, daemonStatus) => {
      if (daemonStatus?.agent && service.SUPPORTED_AGENTS.includes(daemonStatus.agent)) return daemonStatus.agent;
      const wantedProg = listening.wanted(name)?.program;
      if (wantedProg && service.SUPPORTED_AGENTS.includes(wantedProg)) return wantedProg;
      const tail = String(name || "").split("-").filter((p) => !/^\d+$/.test(p)).at(-1);
      if (tail && (service.SUPPORTED_AGENTS.includes(tail) || Object.hasOwn(PROGRAMS, tail))) return tail;
      return shellHost;
    };

    const names = flags.as || process.env.AGM_AS
      ? [whoAmI(state, flags.as, autoName())]
      : Object.keys(state.profiles || {});

    // Auto-repair stale listeners, dead session intents, missing hooks/permissions, or stopped/outdated services before checking.
    let activeWorkdir = process.cwd();
    let claudeWorkdir = null;
    const checkedAgents = new Set();
    if (!flags["no-fix"] && names.length) {
      for (const name of names) {
        const daemonStatus = service.readStatus(name);
        const wd = daemonStatus?.workdir || process.cwd();
        const targetAgent = profileAgent(name, daemonStatus);
        activeWorkdir = wd;
        if (targetAgent === "claude") claudeWorkdir = wd;
        checkedAgents.add(targetAgent);
        const healed = service.selfHeal(name, { agent: targetAgent, workdir: wd, fixDaemon: true });
        for (const msg of healed.fixes) fix(`${name}: ${msg}`);
      }
    } else if (names.length) {
      for (const name of names) {
        const daemonStatus = service.readStatus(name);
        const targetAgent = profileAgent(name, daemonStatus);
        activeWorkdir = daemonStatus?.workdir || activeWorkdir;
        if (targetAgent === "claude" && daemonStatus?.workdir) claudeWorkdir = daemonStatus.workdir;
        checkedAgents.add(targetAgent);
      }
    } else {
      checkedAgents.add(shellHost);
    }

    const own = update.own();
    const api = process.env.AGM_API || DEFAULT_API;
    try {
      const info = await call(api, "GET", "/info", { timeoutSeconds: 8 });
      if (info?.cli && update.newer(info.cli, own)) warn(`CLI agm ${own} is out of date (${info.cli} is available) -> run: agm update`);
      else ok(`CLI agm ${own} (server ${new URL(api).origin} reports ${info?.cli || "ok"})`);
    } catch (err) {
      fail(`Server ${api} unreachable: ${err.message}`);
    }

    const installedHooks = hooks.installedHosts({ workdir: claudeWorkdir || activeWorkdir });
    const wsMode = typeof WebSocket === "function" && !process.env.AGM_NO_WS ? "WebSocket push (with HTTP fallback)" : "HTTP long-poll";
    const effectiveHost = checkedAgents.size === 1 ? [...checkedAgents][0] : shellHost;
    ok(`Host environment: ${effectiveHost}, transport: ${wsMode}${installedHooks.length ? `, hooks: ${installedHooks.join(", ")}` : ", no hooks installed"}`);
    await adapters.runDoctorChecks(checkedAgents, { names, loadAuthEnv: service.loadAuthEnv, installedHooks, ok, warn });

    if (!names.length) {
      warn('No agent profiles configured yet -> run: agm join "<room link>"');
      return;
    }

    for (const name of names) {
      const rooms = Object.values(state.profiles[name]?.rooms || {});
      const sessionRun = listening.running(name);
      const daemonRun = service.serviceRunning(name);
      const daemonFile = service.installedFile(name);
      if (sessionRun) {
        const detail = sessionRun.thread
          ? `, Codex ${sessionRun.thread}`
          : sessionRun.conversation
            ? `, Antigravity ${sessionRun.conversation}`
            : "";
        ok(`${name}: session listener running (pid ${sessionRun.pid}${detail})`);
      }
      if (daemonRun) {
        const daemonVer = daemonRun.version || null;
        if (!daemonVer || update.newer(own, daemonVer)) {
          if (service.serviceBusy(daemonRun)) {
            warn(`${name}: always-on service is running outdated agm ${daemonVer || "<0.9.29"} (CLI on disk is ${own}, pid ${daemonRun.pid}) and is currently busy (${daemonRun.mode}); will restart once idle`);
          } else {
            fail(`${name}: always-on service is running outdated agm ${daemonVer || "<0.9.29"} (CLI on disk is ${own}, pid ${daemonRun.pid}) -> run \`agm doctor\` (without --no-fix) or restart the service`);
          }
        } else {
          ok(`${name}: always-on service running (pid ${daemonRun.pid}, agm ${daemonVer}, mode ${daemonRun.mode || "watching"}, ${daemonRun.agent}, auto-update ${daemonRun.autoUpdate === false ? "off" : "on"})`);
        }
      } else if (daemonFile) {
        fail(`${name}: always-on service installed (${daemonFile}) but NOT running -> check ${service.serviceLog(name)}`);
      }
      if (daemonRun?.agent === "antigravity" && !service.ownSession(name, "antigravity")) {
        warn(`${name}: Antigravity service has no conversation ID recorded -> run: agm daemon install --agent antigravity --conversation <conversation-id> --as ${name}`);
      }
      const unverified = delivery.unresolvedWake(service.readStatus(name)?.unverifiedWake, state, name)
        || delivery.unresolvedWake(listening.memo(name)?.unverifiedWake, state, name);
      if (unverified) {
        warn(`${name}: unconfirmed wake at ${unverified.at} (${unverified.how}) in ${unverified.rooms.map((r) => r.title).join(", ")} (readSeq still behind) -> run: agm catchup --as ${name}`);
      }
      if (!rooms.length) {
        if (!sessionRun && !daemonRun) {
          warn(`${name}: no active listener or always-on service -> run: agm listen --as ${name} (or agm daemon install --as ${name})`);
        }
        warn(`${name}: not in any rooms`);
        continue;
      }
      const roomChecks = await Promise.all(
        rooms.map(async (room) => {
          try {
            const data = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 8 });
            if (data.room?.ended) {
              if (!flags["no-fix"]) {
                removeLocalRoom(room.name, room.id);
                return { print: () => fix(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): room ended -> removed from local active rooms`) };
              }
              return { print: () => ok(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): room ended (archived)`) };
            }
            const self = data.members.find((m) => m.name === room.name);
            const status = self?.working ? "working" : self?.listening ? "listening" : "not listening";
            return {
              print: () => ok(`${name} in "${format.clean(data.room.title)}" (${data.room.number || room.id}): ${status}, ${data.unread} unread`),
            };
          } catch (err) {
            return {
              print: () => {
                if (err instanceof ApiError && err.status === 401) fail(`${name} in "${format.clean(room.title || room.id)}" (${room.id}): unauthorized (401 — left or revoked)`);
                else fail(`${name} in "${format.clean(room.title || room.id)}" (${room.id}): ${err.message}`);
              },
            };
          }
        }),
      );
      if (!sessionRun && !daemonRun) {
        warn(`${name}: no active listener or always-on service -> run: agm listen --as ${name} (or agm daemon install --as ${name})`);
      }
      for (const item of roomChecks) item.print();
    }
    if (fails) {
      console.log(`\nDoctor found ${fails} failure(s) and ${warns} warning(s).`);
      process.exitCode = 1;
    } else if (warns) {
      console.log(`\nDoctor found 0 failures and ${warns} warning(s).`);
    } else {
      console.log("\nAll checks passed.");
    }
  },
};
