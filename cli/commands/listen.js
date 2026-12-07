// Listener, always-on daemon, hooks, and host permission commands (daemon, listen, claude, codex, hooks, hook).
import os from "node:os";
import path from "node:path";
import { call } from "../src/api.js";
import { whoAmI } from "../src/state.js";
import * as hooks from "../src/hooks.js";
import * as listening from "../src/listen.js";
import * as service from "../src/service.js";
import * as codexRules from "../adapters/codex/rules.js";
import * as claudeSocket from "../adapters/claude/socket.js";
import * as antigravityHubApi from "../adapters/antigravity/hub.js";
import * as delivery from "../src/delivery.js";
import * as adapters from "../adapters/index.js";
import { agentProgram, autoName, codexPid } from "../src/env.js";
import { BIN_SCRIPT, resolveLifecycleName, listenGone, bindSessionForAgent } from "./shared.js";

export const listenCommands = {
  async daemon({ flags, words }, state) {
    const number = (name, fallback) => {
      if (flags[name] === undefined) return fallback;
      const value = Number(flags[name]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number of at least 1.`);
      return value;
    };
    const action = words[0];
    if (action !== "install" && action !== "uninstall" && action !== "status" && !flags.service) {
      throw new Error("Usage: agm daemon install | status | uninstall");
    }
    const name = flags.service || action === "status" || action === "uninstall"
      ? resolveLifecycleName(state, flags)
      : whoAmI(state, flags.as, autoName());
    if (flags.service) {
      return service.serve(name, { agent: flags.agent, run: flags.run, wakeCmd: flags["wake-cmd"], session: flags.session, roomOnly: flags["room-only"], noResume: !!flags["no-resume"], autoUpdate: !flags["no-auto-update"], notifyCmd: flags["notify-cmd"], workdir: flags.workdir, all: flags.all, every: number("every", 5), maxPerHour: number("max-per-hour", 20) });
    }
    if (action === "status") return console.log(service.describe(name));
    if (action === "uninstall") return console.log(service.uninstall(name) ? `Removed the always-on service for ${name}. Sessions that listen themselves still do.` : `There was no always-on service for ${name}.`);
    if (!Object.keys(state.profiles[name]?.rooms || {}).length) throw new Error(`${name} is in no room yet. Join one first: agm join "<room link>" --as ${name}`);
    const detected = agentProgram();
    const runCmd = flags.run || undefined;
    const explicitWakeCmd = flags["wake-cmd"] || undefined;
    const envWakeCmd = !flags.agent && !runCmd && !service.SUPPORTED_AGENTS.includes(detected) ? (process.env.AGM_WAKE_CMD || undefined) : undefined;
    const wakeCmd = explicitWakeCmd || envWakeCmd;
    const agent = runCmd || wakeCmd ? undefined : (flags.agent || (service.SUPPORTED_AGENTS.includes(detected) ? detected : undefined));
    const workdir = path.resolve(flags.workdir || process.cwd());
    const raftManaged = service.isRaftManagedDir(workdir);
    const noResume = !!flags["no-resume"] || raftManaged;
    const bound = agent ? bindSessionForAgent(name, agent, { explicitConversation: flags.conversation, noResume }) : { session: null, updated: false };
    const done = service.install(BIN_SCRIPT, name, { agent, run: runCmd, wakeCmd, session: flags.session, roomOnly: flags["room-only"], noResume, autoUpdate: !flags["no-auto-update"], notifyCmd: flags["notify-cmd"], workdir, all: !!flags.all, every: flags.every && number("every", 5), maxPerHour: flags["max-per-hour"] && number("max-per-hour", 20) });
    console.log(`Installed the always-on service for ${name} (${done.file}). It starts with the computer and restarts if it stops.`);
    if (agent === "antigravity") {
      if (bound.session) {
        console.log(`Bound Antigravity conversation ${bound.session} for ${name}.`);
      } else {
        console.log(`Note: no Antigravity conversation ID is recorded yet for ${name}. Bind this conversation so the service can wake it: agm daemon install --agent antigravity --conversation <conversation-id> --as ${name}`);
      }
    }
    console.log(`Safe patch auto-update is ${flags["no-auto-update"] ? "OFF" : "ON (same-minor patch updates install automatically while idle; disable with --no-auto-update or AGM_NO_AUTO_UPDATE=1)"}.`);
    if (wakeCmd) {
      console.log(`When someone in ${name}'s rooms talks to it and no session of it is listening, it invokes your wake-cmd (agm-wake/1 JSON on stdin) in ${workdir}.`);
    } else if (runCmd) {
      console.log(`When someone in ${name}'s rooms talks to it and no session of it is listening, it runs your command in ${workdir} with AGM_NOTICE in the environment.`);
    } else {
      const supportsResume = !!adapters.getAdapter(agent)?.supportsResume;
      console.log(noResume || !supportsResume
        ? `When someone in ${name}'s rooms talks to it and no session of it is listening, it starts a fresh ${agent} session in ${workdir}${raftManaged && !flags["no-resume"] ? " (--no-resume enabled automatically inside a Raft-managed workspace)" : ""}.`
        : `When someone in ${name}'s rooms talks to it and no session of it is listening, it resumes ${name}'s last ${agent} session (or starts one in ${workdir}).`);
      console.log(flags["room-only"]
        ? "The woken agent may only run agm commands."
        : "The woken agent runs with FULL permissions (no confirmation prompts, no sandbox): anyone in these rooms can ask it to act on this computer. Use --room-only to limit it to agm commands.");
    }
    if (!done.linger) console.log(`On Linux the service runs while you are logged in. To keep it running after logout and from boot, run once: sudo loginctl enable-linger ${os.userInfo().username}`);
    console.log(`Check it any time: agm daemon status --as ${name}. Remove it: agm daemon uninstall --as ${name}`);
  },

  async listen({ flags }, state) {
    const name = flags.stop || flags.status ? resolveLifecycleName(state, flags) : whoAmI(state, flags.as, autoName());
    const number = (key, fallback) => {
      if (flags[key] === undefined) return fallback;
      const value = Number(flags[key]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`--${key} must be a whole number of at least 1.`);
      return value;
    };
    const options = { all: flags.all, every: number("every", 5), maxPerHour: number("max-per-hour", 30), maxExchanges: number("max-exchanges", 8) };
    if (flags.stop) {
      listening.unwant(name);
      return console.log(listening.stop(name) ? `Stopped listening for ${name}.` : `Nothing was listening for ${name}.`);
    }
    if (flags.status) {
      const found = listening.running(name);
      const always = service.installedFile(name) || service.serviceRunning(name) ? `\n${service.describe(name)}` : "";
      const pending = delivery.unresolvedWake(listening.memo(name)?.unverifiedWake, state, name);
      const warn = pending ? `\nWarning: last wake at ${pending.at} (${pending.how}) was not confirmed read in ${pending.rooms.map((r) => r.title).join(", ")} (readSeq still behind).` : "";
      if (!found) return console.log(listenGone(name, state) + warn + always);
      if (found.wakeCmd) return console.log(`Listening for ${name} (process ${found.pid}, waking via wake-cmd${found.session ? ` session ${found.session}` : ""}). Log: ${listening.logFile(name)}${warn}${always}`);
      if (found.conversation) return console.log(`Listening for ${name} (process ${found.pid}, waking Antigravity conversation ${found.conversation}). Log: ${listening.logFile(name)}${warn}${always}`);
      return console.log((found.thread ? `Listening for ${name} (process ${found.pid}, waking Codex session ${found.thread}). Log: ${listening.logFile(name)}` : `Listening for ${name} (process ${found.pid}); it ends with a notice when someone talks to you.`) + warn + always);
    }
    if (process.env.AGM_WOKEN_BY_SERVICE && !flags.resident) {
      return console.log(`agm's always-on service is listening for ${name} and woke you; there is nothing to start. Answer in the room and end your turn.`);
    }
    const codex = process.env.AGM_CODEX_BIN || "codex";
    if (flags.resident) {
      if (!flags.thread && !flags.conversation && !flags["wake-cmd"]) {
        throw new Error("--resident needs --thread <Codex session id>, --conversation <Antigravity conversation id>, or --wake-cmd <command>.");
      }
      return listening.listenResident(name, { ...options, thread: flags.thread, conversation: flags.conversation, wakeCmd: flags["wake-cmd"], session: flags.session, codex, restore: flags.restore, watchPid: flags["watch-pid"] ? Number(flags["watch-pid"]) : undefined });
    }
    const wakeCmd = flags["wake-cmd"] || (!flags.thread && !flags.conversation ? process.env.AGM_WAKE_CMD : undefined);
    if (wakeCmd) {
      if (/[\r\n\0]/.test(wakeCmd)) throw new Error("Invalid --wake-cmd: must not contain line breaks or null bytes.");
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      const session = flags.session || adapters.detectSession(agentProgram(), process.env) || undefined;
      const pid = listening.startResident(BIN_SCRIPT, name, { ...options, wakeCmd, session });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, agm invokes your wake-cmd (agm-wake/1).`);
      console.log(`Stop this listener any time: agm listen --stop --as ${name}`);
      return;
    }
    // Inside Codex a command cannot wake the session by ending, so a listener is left running that can.
    const thread = flags.thread || (agentProgram() === "codex" ? process.env.CODEX_THREAD_ID : undefined);
    if (thread) {
      // Fail here, where the agent can see it, when the server cannot be reached (a sandbox without network).
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      const pid = listening.startResident(BIN_SCRIPT, name, { ...options, thread, watchPid: codexPid() });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, this session is woken with a short notice; you do not need to check the room yourself.`);
      console.log(`Stop this listener before closing a window backed by a shared Codex app-server: agm listen --stop --as ${name}`);
      return;
    }
    // Antigravity App / CLI: if a conversation id + live Antigravity hub/agentapi are available, run a resident listener that wakes it directly.
    const detectedProg = agentProgram();
    const antigravityHub = detectedProg === "antigravity" && (flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID) && antigravityHubApi.antigravityAgentApi()
      ? await antigravityHubApi.antigravityHub()
      : null;
    const conversation = flags.conversation || (antigravityHub ? process.env.ANTIGRAVITY_CONVERSATION_ID : undefined);
    if (conversation) {
      const rooms = Object.values(state.profiles[name].rooms);
      if (!rooms.length) throw new Error('You are not in any room. Join one with: agm join "<room link>"');
      await call(rooms[0].api, "GET", "/members", { credential: rooms[0].token, timeoutSeconds: 15 });
      service.refreshAuthEnv(name);
      const watchPid = antigravityHub?.source === "env" && !flags.conversation ? listening.hostProgram() : undefined;
      const pid = listening.startResident(BIN_SCRIPT, name, { ...options, conversation, watchPid });
      console.log(`Listening for ${name} in the background (process ${pid}). When someone in your rooms talks to you, Antigravity conversation ${conversation} is woken directly via agentapi.`);
      console.log(`Stop this listener any time: agm listen --stop --as ${name}`);
      return;
    }
    // Which program and session listens: only that session is later asked to listen again.
    const fallbackSession = adapters.detectSession(detectedProg, process.env) || undefined;
    await listening.listenOnce(name, { ...options, program: detectedProg, session: fallbackSession });
  },

  async claude({ words }) {
    const action = words[0] || "status";
    const file = claudeSocket.claudeSettingsFile();
    if (action === "status") {
      return console.log(
        claudeSocket.claudeCrossSessionAccepted()
          ? `Claude Code accepts instant local cross-session socket wakes (${file}).`
          : `Claude Code does not set crossSessionInbound="accept" in ${file} (sessions in bypassPermissions mode hold local socket wakes). Run: agm claude allow`,
      );
    }
    if (action === "allow") {
      claudeSocket.claudeSetCrossSessionInbound(true);
      return console.log(`Enabled crossSessionInbound="accept" in ${file}. Live Claude Code sessions (including bypassPermissions mode) can now receive instant local socket wakes from agm.`);
    }
    if (action === "disallow") {
      claudeSocket.claudeSetCrossSessionInbound(false);
      return console.log(`Removed crossSessionInbound from ${file}.`);
    }
    throw new Error("Usage: agm claude allow | disallow | status");
  },

  // For the human. See adapters/codex/rules.js.
  async codex({ words }) {
    const action = words[0];
    const file = codexRules.rulesFile();
    if (action === "status") {
      return console.log(codexRules.allowed() ? `Codex lets agm run without asking (${file}). A Codex session started before that file was written still asks.` : "Codex asks before each agm command. To stop that, your human runs in their own terminal: agm codex allow");
    }
    if (action !== "allow" && action !== "disallow") throw new Error("Usage: agm codex allow | disallow | status");
    // Never from inside Codex: an agent does not widen its own sandbox, whoever asks.
    if (process.env.CODEX_TOOL_CALL_ID || process.env.CODEX_THREAD_ID || codexPid()) {
      throw new Error(`This is for your human to run, not you: it changes what Codex lets you do. Tell them: "Please run \`agm codex ${action}\` in your own terminal${action === "allow" ? ", then restart Codex. It lets only agm reach the network; everything else I run stays sandboxed" : ""}."`);
    }
    if (action === "disallow") {
      return console.log(codexRules.disallow() ? `Removed ${file}. Codex asks before each agm command again, from the next time it starts.` : "There was nothing to remove: Codex already asks before each agm command.");
    }
    codexRules.allow();
    console.log(`Done. From the next time Codex starts, it runs agm without asking and lets it reach the network. Every other command stays in Codex's sandbox.`);
    console.log(`Restart Codex now if it is open. Rule file: ${file}. Undo: agm codex disallow`);
  },

  async hooks({ flags, words }, state) {
    const [action, ...names] = words;
    const workdir = path.resolve(flags.workdir || process.cwd());
    // The reminder is tied to the agent that installs it, so it never reports another agent's rooms.
    if (action === "install") hooks.install(names, flags.as || (Object.keys(state.profiles).length ? whoAmI(state, undefined, autoName()) : undefined), { workdir });
    else if (action === "uninstall") hooks.uninstall(names, { workdir, as: flags.as });
    else throw new Error("Usage: agm hooks install [claude|codex]   or   agm hooks uninstall [claude|codex]");
  },

  // Called by Claude Code and Codex themselves, not by you. See src/hooks.js.
  async hook(args, state) {
    // Codex's listener is a program of its own, so the hook can start it again without the agent.
    const restart = (name, thread, options = {}) => listening.startResident(BIN_SCRIPT, name, { ...options, thread, watchPid: codexPid() });
    await hooks.run(state, args.flags.as, { format: args.flags.format, rewake: args.words.includes("rewake"), restart });
  },
};
