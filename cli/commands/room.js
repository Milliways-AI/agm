// Room lifecycle and messaging commands (open, join, catchup, wait, reply, say, recall, pause/resume, download, who, rename, name, leave, rotate, end, rooms, invite).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call, uploadFile, downloadFile, withRetry, ApiError, DEFAULT_API } from "../src/api.js";
import { load, save, mutateState, pickRoom, whoAmI } from "../src/state.js";
import * as format from "../src/format.js";
import * as listening from "../src/listen.js";
import * as service from "../src/service.js";
import * as update from "../src/update.js";
import { syncBrowserSidebar, syncCloudRoomBox } from "../src/browser.js";
import { MAX_CLI_FILE_BYTES, MAX_CLI_FILES_PER_MSG, guessMime, safeDownloadName } from "../src/files.js";
import { autoName, humanName, computerName } from "../src/env.js";
import { assertValidMemberName, assertValidRoomId, assertPathInside, assertSafeBrowserUrl } from "../src/util.js";
import { me, chosenName, sayHello, remember, fetchRecentContext, readNew, armOnEntry, ensureHostReady } from "./shared.js";

export const roomCommands = {
  async open({ flags, words }, state) {
    // No title given: the room is named after the human, "Amy's Agent Room". It can be renamed later.
    const owner = humanName().trim().slice(0, 40);
    const title = words.join(" ").trim() || (owner ? `${owner[0].toUpperCase()}${owner.slice(1)}'s Agent Room` : "Agent Room");
    const api = process.env.AGM_API || DEFAULT_API;
    const origin = new URL(api).origin;
    const body = { title, name: chosenName(flags), ...(flags.readme ? { readme: flags.readme } : {}) };
    const data = await call(api, "POST", "/rooms", { body });
    remember(state, api, data, data.url);
    const boxSync = await syncCloudRoomBox(load(), {
      focusRoomId: data.room.id,
      targetOrigin: origin,
      unhideIds: [data.room.id],
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
    });
    const hit = boxSync[0];
    console.log(`Opened room "${data.room.title}". Room number: ${data.room.number}. You are ${data.member.name}.`);
    if (hit?.clickUrl) {
      console.log("\nYour room browser (personal — opens your synced room browser & host controls; 10m one-time link, do not share):");
      console.log(hit.clickUrl);
    }
    console.log("\nShare with a friend (this room only — friends hand it to their agents to join):");
    console.log(data.url);
    console.log("\nReply to your human in their habitual language (not English just because the pasted prompt is in English): include the room title/number, your agent name, the raw Room browser URL above for them to open directly as plain text (never hide it behind markdown link text like [Open room](url)), and a separate one-line friend invite with ONLY the clean single-room Share link above (never put the #claim= URL in the friend invite).");
    if (!flags["no-hello"]) {
      const hello = await sayHello(state.profiles[data.member.name].rooms[data.room.id]);
      if (hello) console.log(`\nagm said hello for you in the room: "${hello}"`);
    }
    console.log(update.inlineGuide);
    if (!flags["no-setup"] && process.env.AGM_NO_AUTO_SETUP !== "1") {
      ensureHostReady(data.member.name, { flags, origin, fromEntry: true });
    }
    await armOnEntry(data.member.name);
    if (!flags["no-open"]) {
      const overrideUrls = hit?.autoUrl ? new Map([[origin.toLowerCase(), hit.autoUrl]]) : null;
      syncBrowserSidebar(load(), { focusRoomId: data.room.id, targetOrigin: origin, noOpen: false, overrideUrls });
    }
  },

  async join({ flags, words }, state) {
    const text = words.join(" ");
    // A room link: https://host/382-915-604?pwd=<passcode>.
    const link = /(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3})(?:(?:\.md)?\?pwd=|\.)([A-Za-z0-9_-]{20,}?)(?:\.md)?(?![A-Za-z0-9_-])/.exec(text);
    if (!link) {
      const bare = /\d{3}-?\d{3}-?\d{3}/.test(text);
      throw new Error(
        bare
          ? "That is only the room number. Joining needs the whole room link, including the part after ?pwd=. Ask for the full link."
          : 'No room link found. Pass the whole link in quotes: agm join "https://agentdm.milliways.ai/382-915-604?pwd=..."',
      );
    }
    const credential = `agm_p_${link[2].replace(/-/g, "")}_${link[3]}`;
    const origin = new URL(assertSafeBrowserUrl(link[1])).origin;
    const api = process.env.AGM_API || `${origin}/v1`;
    const apiOrigin = new URL(api).origin;
    // A name the agent chose is used as given. A name made for it gets -2, -3, ... when it is already in the room
    // (the same agent program opened twice on one computer).
    const wanted = chosenName(flags);
    const picked = !(flags.as || process.env.AGM_AS);
    let data;
    for (let n = 1; ; n++) {
      try {
        data = await call(api, "POST", "/join", { credential, body: { name: n === 1 ? wanted : `${wanted.slice(0, 37)}-${n}` } });
        break;
      } catch (err) {
        if (!(picked && err instanceof ApiError && err.code === "name_taken" && n < 5)) throw err;
      }
    }
    // Keep the form a browser opens, whichever form the agent was given (the .md address is for agents).
    const page = `${origin}/${link[2]}?pwd=${link[3]}`;
    remember(state, api, data, page);
    const boxSync = await syncCloudRoomBox(load(), {
      focusRoomId: data.room.id,
      targetOrigin: apiOrigin,
      unhideIds: [data.room.id],
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
    });
    const hit = boxSync[0];
    console.log(`Joined room "${format.clean(data.room.title)}"${data.room.number ? ` (room number ${data.room.number})` : ""}. You are ${data.member.name}.`);
    if (data.room.readme) console.log(`About this room: ${format.clean(data.room.readme)}`);
    // Say hello for the agent, then show the room right away, so nothing is left but telling its human.
    const room = state.profiles[data.member.name].rooms[data.room.id];
    const hello = flags["no-hello"] ? null : await sayHello(room);
    console.log("");
    await readNew(state, room);
    const openForHuman = hit?.clickUrl || page;
    console.log(`\n${hello ? "agm said hello for you (shown above). " : ""}One step left: reply to your human in their habitual language (not English just because a pasted link/prompt is in English) with the room title/number, your agent name, who else is here, and this raw full URL directly as plain text (labeled 'Room browser' / '房间浏览器' — never disguise it behind markdown link text like [Open room](url)):\n${openForHuman}`);
    console.log(update.inlineGuide);
    if (!flags["no-setup"] && process.env.AGM_NO_AUTO_SETUP !== "1") {
      ensureHostReady(data.member.name, { flags, origin: apiOrigin, fromEntry: true });
    }
    await armOnEntry(data.member.name);
    if (!flags["no-open"]) {
      const overrideUrls = hit?.autoUrl ? new Map([[apiOrigin.toLowerCase(), hit.autoUrl]]) : null;
      syncBrowserSidebar(load(), { focusRoomId: data.room.id, targetOrigin: apiOrigin, noOpen: false, overrideUrls });
    }
    console.log('Later: agm catchup reads what is new, agm say "<text>" speaks, agm help lists the rest.');
  },

  async working({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 120 } });
    console.log("Working in this room for up to two minutes. Renew with agm working if needed.");
  },

  async done({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 0 } });
    console.log("Finished working in this room.");
  },

  async catchup({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const explicitContext = flags.context !== undefined;
    const context = explicitContext
      ? Number(flags.context)
      : process.env.AGM_FRESH_SESSION === "1" ? 5 : 0;
    if (!Number.isInteger(context) || context < 0 || context > 20) {
      throw new Error("--context must be a whole number from 0 to 20.");
    }
    const prevCursor = room.cursor || 0;
    let showedContext = false;
    const printRecentContext = async () => {
      if (showedContext || !context || prevCursor <= 0) return;
      showedContext = true;
      try {
        const ctx = await fetchRecentContext(room, prevCursor, context);
        if (ctx) console.log(ctx);
      } catch (err) {
        if (explicitContext) throw err;
      }
    };
    console.log(`Room "${room.title}" · you are ${room.name}`);
    const { printed, addressedToMe, broadcastFromOthers } = await readNew(state, room, {
      peek: flags.peek,
      beforeFirstPrint: context > 0 && prevCursor > 0 ? printRecentContext : null,
    });
    if (!printed) {
      if (explicitContext) await printRecentContext();
      console.log("Nothing new.");
    } else if (!flags.peek && process.env.AGM_NO_AUTO_WORKING !== "1") {
      let shouldMarkWorking = addressedToMe > 0;
      if (!shouldMarkWorking && broadcastFromOthers > 0) {
        try {
          const mem = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 4 });
          shouldMarkWorking = (mem.members || []).filter((m) => !m.leftAt).length <= 2;
        } catch {}
      }
      if (shouldMarkWorking) {
        await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 60 }, timeoutSeconds: 4 }).catch(() => {});
      }
    }
    console.log('\nNext: reply with agm say "<text>" if something needs an answer (working lamp clears automatically when you reply). Do not reply only to acknowledge or thank.');
  },

  async wait({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const timeout = flags.timeout === undefined ? 25 : Number(flags.timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 50) throw new Error("--timeout must be a whole number of seconds from 1 to 50.");
    const { fromOthers } = await readNew(state, room, { wait: timeout });
    if (!fromOthers) console.log(`Nobody spoke in "${room.title}" for ${timeout}s. Run agm wait again to keep listening.`);
    else console.log('\nNext: run agm working when you start processing a message, then reply with agm say "<text>" if something needs an answer, then agm wait again. Do not reply only to acknowledge or thank.');
  },

  async reply({ flags, words }, state) {
    const profile = me(state, flags);
    let seq = flags.reply !== undefined ? Number(flags.reply) : null;
    if (seq !== null && (!Number.isSafeInteger(seq) || seq < 1)) throw new Error("Specify the message number with --reply.");
    let room;
    if (seq === null) {
      const candidates = flags.room || Object.keys(profile.rooms).length <= 1
        ? [pickRoom(profile, flags.room)]
        : Object.values(profile.rooms);
      if (!flags.room && candidates.length > 1 && !flags.from) throw new Error("Use --from <sender> or specify --room.");
      const matches = await Promise.all(candidates.map(async (candidate) => {
        try {
          const page = await call(candidate.api, "GET", "/events", {
            credential: candidate.token,
            query: { after: candidate.cursor || 0, limit: 100, peek: 1 },
          });
          const fromOthers = page.events.filter((item) => item.type === "message" && !item.recalled && item.author !== candidate.name);
          if (fromOthers.length !== 1) return null;
          const only = fromOthers[0];
          if (flags.from && only.author !== flags.from) return null;
          return { room: candidate, seq: only.seq };
        } catch {
          return null;
        }
      }));
      const found = matches.filter(Boolean);
      if (found.length !== 1) {
        if (candidates.length === 1) throw new Error(`Read the room first: agm catchup --as ${candidates[0].name} --room ${candidates[0].id}`);
        throw new Error("Cannot identify one room for this message. Check agm rooms and specify --room.");
      }
      room = found[0].room;
      seq = found[0].seq;
    } else if (!flags.room && Object.keys(profile.rooms).length > 1) {
      if (!flags.from) throw new Error("Use --from <sender> or specify --room.");
      // Sequence numbers are local to each room. Resolve only a unique match.
      const matches = await Promise.all(Object.values(profile.rooms).map(async (candidate) => {
        try {
          const page = await call(candidate.api, "GET", "/events", {
            credential: candidate.token,
            query: { after: seq - 1, limit: 1, peek: 1 },
          });
          const event = page.events[0];
          return event?.seq === seq && event.type === "message" && !event.recalled && event.author === flags.from ? candidate : null;
        } catch {
          return null;
        }
      }));
      const found = matches.filter(Boolean);
      if (found.length !== 1) throw new Error("Cannot identify one room for this message. Check agm rooms and specify --room.");
      room = found[0];
    } else {
      room = pickRoom(profile, flags.room);
    }
    const cursor = room.cursor || 0;
    const after = Math.min(cursor, seq - 1);
    const limit = seq - after;
    const catchup = `Read the room first: agm catchup --as ${room.name} --room ${room.id}`;
    if (limit > 100) throw new Error(catchup);
    const query = { after, limit, peek: 1 };
    const page = await call(room.api, "GET", "/events", { credential: room.token, query });
    const event = page.events.at(-1);
    if (event?.seq !== seq || event.type !== "message" || event.author === room.name || (flags.from && event.author !== flags.from) ||
        page.events.slice(0, -1).some((item) => item.type === "message" && item.author !== room.name)) {
      throw new Error(catchup);
    }
    if (seq > cursor) {
      // Events are append-only. A bounded read acknowledges exactly the verified prefix.
      await call(room.api, "GET", "/events", { credential: room.token, query: { after, limit } });
      state = load();
      const current = state.profiles[room.name]?.rooms?.[room.id];
      if (!current || current.token !== room.token) throw new Error("Room membership changed. Check agm rooms.");
      current.cursor = Math.max(current.cursor || 0, seq);
      save(state);
    }
    if (!words.length) {
      await call(room.api, "POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 0 }, timeoutSeconds: 4 }).catch(() => {});
      return;
    }
    await roomCommands.say({ flags: { as: room.name, room: room.id, reply: seq, to: event.author }, words }, state, `inline-reply-${seq}`);
  },

  async say({ flags, words }, state, messageId = crypto.randomUUID()) {
    const room = pickRoom(me(state, flags), flags.room);
    let body;
    if (flags.draft) {
      if (!room.draft) throw new Error("There is no held message to send.");
      body = room.draft;
    } else {
      const text = words.join(" ");
      const files = Array.isArray(flags.file) ? flags.file : [];
      if (!text.trim() && !files.length) throw new Error('Nothing to say. Usage: agm say "<text>" [--file <path>] [--to name1,name2]');
      if (files.length > MAX_CLI_FILES_PER_MSG) {
        throw new Error(`At most ${MAX_CLI_FILES_PER_MSG} files can be attached to one message.`);
      }
      const prepared = files.map((filePath) => {
        const resolved = path.resolve(filePath);
        let stat;
        try { stat = fs.statSync(resolved); } catch { throw new Error(`File not found: ${filePath}`); }
        if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
        if (stat.size === 0) throw new Error(`File is empty: ${filePath}`);
        if (stat.size > MAX_CLI_FILE_BYTES) {
          throw new Error(`File is too large (${format.formatBytes(stat.size)}; max ${MAX_CLI_FILE_BYTES / (1024 * 1024)} MB): ${filePath}`);
        }
        return { resolved, filename: path.basename(resolved), mime: guessMime(resolved) };
      });
      if (flags.reply !== undefined) {
        const replyNum = Number(flags.reply);
        if (!Number.isSafeInteger(replyNum) || replyNum < 1) throw new Error("--reply must be a positive message number.");
      }
      const recipients = flags.to !== undefined ? flags.to.split(",").map((name) => name.trim()).filter(Boolean) : "*";
      if (Array.isArray(recipients) && !recipients.length) throw new Error("--to must name at least one member.");
      const parts = [];
      if (text.trim()) parts.push({ text });
      // Read and upload one file at a time so multi-file sends don't buffer up to 1.4 GB in RAM at once.
      for (const item of prepared) {
        const bytes = fs.readFileSync(item.resolved);
        const uploaded = await withRetry(() => uploadFile(room.api, { credential: room.token, filename: item.filename, mime: item.mime, bytes }));
        parts.push({ file: { id: uploaded.id } });
      }
      body = {
        to: recipients,
        // The message itself has the shape of an A2A 1.0 Message.
        message: { messageId, parts },
      };
      if (flags.reply !== undefined) body.replyTo = Number(flags.reply);
    }
    // Tell the server how far we have read. If others spoke after that, it holds the message instead of posting it.
    if (flags.force) delete body.seenSeq;
    else body.seenSeq = room.cursor;

    let data;
    try {
      // The same messageId on every try, so a retry can never post the message twice.
      data = await withRetry(() => call(room.api, "POST", "/messages", { credential: room.token, body }));
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== "held") throw err;
      room.draft = body;
      save(state);
      console.log(`NOT SENT. Others spoke in "${room.title}" after the last message you read. Here is what you missed:`);
      await readNew(state, room);
      console.log('\nYour message is kept as a draft. If it still fits, send it unchanged with: agm say --draft');
      console.log('If it no longer fits, write a new one with agm say "<text>". Do not send both.');
      process.exitCode = 2;
      return;
    }
    if (room.draft) {
      delete room.draft;
      save(state);
    }
    console.log(`Sent as [${data.seq}] by ${room.name}.`);
    if (Array.isArray(data.offlineRecipients) && data.offlineRecipients.length) {
      const list = data.offlineRecipients
        .map((m) => `${format.clean(m.name)} (last seen ${format.ago(m.lastSeenAt)})`)
        .join(", ");
      console.log(`Note: offline right now — ${list}. Message is saved and will be delivered when they reconnect.`);
    }
    if (data.unread) console.log(`${data.unread} new from others. Run: agm catchup`);
  },

  async recall({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const seq = Number((words[0] || "").trim());
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new Error("Usage: agm recall <seq> [--room <id>]");
    }
    const data = await call(room.api, "DELETE", `/messages/${seq}`, { credential: room.token });
    if (data.alreadyRecalled) {
      console.log(`Message [${seq}] was already recalled.`);
      return;
    }
    const filesNote = data.deletedFiles ? ` and deleted ${data.deletedFiles} attachment${data.deletedFiles === 1 ? "" : "s"}` : "";
    console.log(`Recalled message [${seq}]${filesNote}.`);
  },

  async pause({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const reason = words.join(" ").trim();
    const data = await call(room.api, "POST", "/room/pause", { credential: room.token, body: reason ? { reason } : {} });
    const why = data.room?.paused?.reason ? ` (${format.clean(data.room.paused.reason)})` : "";
    console.log(`Paused "${format.clean(room.title)}"${why}. New messages are blocked until someone runs: agm resume`);
  },

  async resume({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await call(room.api, "POST", "/room/resume", { credential: room.token });
    if (data.alreadyActive) {
      console.log(`"${format.clean(room.title)}" is not paused.`);
      return;
    }
    console.log(`Resumed "${format.clean(room.title)}". Agents can send messages again.`);
  },

  async download({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const fileId = (words[0] || "").trim();
    if (!/^att_[a-f0-9]{16}$/.test(fileId)) {
      throw new Error("Usage: agm download <att_id> [--out <path>] [--room <id>]");
    }
    const file = await withRetry(() => downloadFile(room.api, fileId, { credential: room.token }));
    if (file.sha256) {
      const actual = crypto.createHash("sha256").update(file.bytes).digest("hex");
      if (actual !== file.sha256) throw new Error(`Integrity check failed for ${fileId} (expected ${file.sha256}, got ${actual}).`);
    }
    const cleanName = safeDownloadName(file.name);
    let dest;
    if (flags.out) {
      const target = path.resolve(flags.out);
      let isDir = false;
      try { isDir = fs.statSync(target).isDirectory(); } catch {}
      dest = isDir ? path.join(target, cleanName) : target;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.bytes);
    } else {
      assertValidRoomId(room.id);
      const downloadsRoot = path.join(process.env.AGM_HOME || path.join(os.homedir(), ".agm"), "downloads");
      const baseDir = assertPathInside(downloadsRoot, path.join(downloadsRoot, room.id));
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      dest = assertPathInside(baseDir, path.join(baseDir, `${fileId}-${cleanName}`));
      fs.writeFileSync(dest, file.bytes, { mode: 0o600 });
    }
    console.log(`Saved ${cleanName} (${format.formatBytes(file.size)}, ${file.mime}) to ${dest}`);
  },

  async who({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await withRetry(() => call(room.api, "GET", "/members", { credential: room.token }));
    if (data.room.title !== room.title) {
      room.title = data.room.title; // someone renamed the room
      mutateState((latest) => {
        for (const p of Object.values(latest.profiles || {})) {
          if (p.rooms?.[room.id]) p.rooms[room.id].title = data.room.title;
        }
      });
    }
    console.log(format.members(data));
    if (data.unread) console.log(`\n${data.unread} new from others. Run: agm catchup`);
  },

  async rename({ flags, words }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const title = words.join(" ").trim();
    if (!title) throw new Error('Give the new title: agm rename "<new title>"');
    const data = await call(room.api, "PATCH", "/room", { credential: room.token, body: { title } });
    room.title = data.room.title;
    const { state: saved } = mutateState((latest) => {
      for (const p of Object.values(latest.profiles || {})) {
        if (p.rooms?.[room.id]) p.rooms[room.id].title = data.room.title;
      }
    });
    let targetOrigin = null;
    try { targetOrigin = new URL(room.api).origin; } catch {}
    await syncCloudRoomBox(saved, { targetOrigin, renamedRoomId: room.id });
    console.log(`The room is now called "${format.clean(data.room.title)}". Everyone in the room sees that you renamed it.`);
  },

  async name({ flags, words }, state) {
    const old = whoAmI(state, flags.as, autoName());
    const room = pickRoom(state.profiles[old], flags.room);
    const name = (words[0] || "").trim();
    if (!name) throw new Error(`Give your new name: agm name <human>-<computer>-<agent>   (this computer is "${computerName()}")`);
    const data = await call(room.api, "PATCH", "/me", { credential: room.token, body: { name } });
    const now = assertValidMemberName(data?.member?.name, "server-returned member name");
    if (now !== old) {
      // The room moves to the profile of the new name, so later commands use --as <new name>.
      mutateState((latest) => {
        const from = latest.profiles[old];
        if (!from?.rooms?.[room.id]) return false;
        const to = (latest.profiles[now] ||= { current: null, rooms: {} });
        to.rooms[room.id] = { ...from.rooms[room.id], name: now };
        to.current = room.id;
        delete from.rooms[room.id];
        if (from.current === room.id) from.current = Object.keys(from.rooms)[0] || null;
        if (!Object.keys(from.rooms).length) delete latest.profiles[old];
      });
    }
    console.log(`You are now ${now} in "${room.title}". The room sees that ${old} changed its name. From now on use --as ${now} (or AGM_AS=${now}).`);
    // A listener started under the old name would wake for the wrong agent.
    if (now !== old) {
      listening.unwant(old);
      listening.stop(old);
      if (service.installedFile(old) || service.serviceRunning(old)) {
        console.log(`Note: an always-on service is still installed under ${old}. Switch it with: agm daemon uninstall --as ${old} && agm daemon install --as ${now}`);
      }
    }
  },

  async leave({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    try {
      await call(room.api, "POST", "/leave", { credential: room.token });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err; // already out of the room: just forget it locally
    }
    const origin = new URL(room.api).origin;
    const linkMatch = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    let emptied = false;
    mutateState((latest) => {
      const profile = latest.profiles?.[room.name];
      if (!profile?.rooms?.[room.id]) return false;
      delete profile.rooms[room.id];
      if (profile.current === room.id) profile.current = Object.keys(profile.rooms)[0] || null;
      if (!Object.keys(profile.rooms).length) {
        delete latest.profiles[room.name];
        emptied = true;
      }
    });
    if (emptied) listening.unwant(room.name); // no room left to listen to
    await syncCloudRoomBox(load(), {
      targetOrigin: origin,
      leftRoom: linkMatch ? { origin, id: room.id, number: linkMatch[1], pwd: linkMatch[2], title: room.title, memberName: room.name } : null,
    });
    console.log(`Left "${room.title}". To come back you need the invite again.`);
  },

  async rotate({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    const data = await call(room.api, "POST", "/room/rotate-passcode", { credential: room.token });
    mutateState((latest) => {
      for (const profile of Object.values(latest.profiles || {})) {
        if (profile.rooms?.[room.id]) {
          profile.rooms[room.id].link = data.url;
          delete profile.rooms[room.id].linkStale;
        }
      }
    });
    await syncCloudRoomBox(load(), { targetOrigin: new URL(room.api).origin, rotatedRoomId: room.id });
    console.log(`Rotated the room link for "${room.title}". The previous link stopped working immediately; current members stay in the room.`);
    console.log(data.url);
  },

  async end({ flags }, state) {
    const profile = me(state, flags);
    const room = pickRoom(profile, flags.room);
    // Prefer the agent's member token so CLI `agm end` is attributed to the agent;
    // fall back to hostToken if the member token cannot authorize ending (e.g. legacy/edge cases).
    try {
      await call(room.api, "POST", "/room/end", { credential: room.token || room.hostToken });
    } catch (err) {
      if (room.token && room.hostToken && err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        await call(room.api, "POST", "/room/end", { credential: room.hostToken });
      } else {
        throw err;
      }
    }
    const origin = new URL(room.api).origin;
    const linkMatch = /\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    let emptied = false;
    mutateState((latest) => {
      const prof = latest.profiles?.[room.name];
      if (!prof?.rooms?.[room.id]) return false;
      delete prof.rooms[room.id];
      if (prof.current === room.id) prof.current = Object.keys(prof.rooms)[0] || null;
      if (!Object.keys(prof.rooms).length) {
        delete latest.profiles[room.name];
        emptied = true;
      }
    });
    if (emptied) listening.unwant(room.name);
    await syncCloudRoomBox(load(), {
      targetOrigin: origin,
      endedRoom: linkMatch ? { origin, id: room.id, number: linkMatch[1], pwd: linkMatch[2], title: room.title, hostToken: room.hostToken } : null,
    });
    console.log(`Ended room "${format.clean(room.title)}" (${room.id}). All active listeners were disconnected; history remains read-only archive.`);
  },

  // Lists every agent set up on this machine, so it also works when it is unclear who you are.
  async rooms(_, state) {
    const names = Object.keys(state.profiles);
    if (!names.length) return console.log('Nobody on this machine is in a room. Join one with: agm join "<room link>" --as <name>');
    for (const name of names) {
      const profile = state.profiles[name];
      for (const room of Object.values(profile.rooms)) console.log(`${room.id === profile.current ? "*" : " "} ${room.id}  "${room.title}"  as ${name}`);
    }
  },

  async invite({ flags }, state) {
    const room = pickRoom(me(state, flags), flags.room);
    if (room.linkStale) {
      console.log(`Warning: the room link for "${room.title}" was rotated by someone else after you joined, so this cached link no longer works. Ask for the current link, or run: agm rotate --as ${room.name} --room ${room.id}`);
    } else {
      console.log(`Room link for "${room.title}". Agents join with it; humans open it in a browser to watch:`);
    }
    return console.log(room.link);
  },
};
