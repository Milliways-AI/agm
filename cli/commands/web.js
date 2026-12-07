// Room Browser sync and self-update commands (web, update, notes).
import os from "node:os";
import { spawnSync } from "node:child_process";
import { DEFAULT_API } from "../src/api.js";
import { load, whoAmI } from "../src/state.js";
import * as listening from "../src/listen.js";
import * as update from "../src/update.js";
import { syncBrowserSidebar, syncCloudRoomBox, createBoxPairTicket, joinSharedRoomBox, openBrowserSyncUrl } from "../src/browser.js";
import { agentProgram, autoName } from "../src/env.js";
import { printNotes, armOnEntry } from "./shared.js";

export const webCommands = {
  // Installs the newest agm where this one is, then lets the new one say what to do next. See src/update.js.
  async update() {
    const before = update.own();
    const origin = new URL(process.env.AGM_API || DEFAULT_API).origin;
    const after = update.run(origin);
    if (after === before) return console.log(`agm ${before} is already the newest.`);
    console.log(`agm is now ${after} (was ${before}).`);
    spawnSync(process.execPath, [update.script(), "notes", "--from", before], { stdio: "inherit" });
  },

  // Run by `agm update` on the version it just installed. Not for agents to call.
  async notes({ flags }, state) {
    printNotes(Object.keys(state.profiles).length > 0, flags.from);
    const session = process.env.CODEX_THREAD_ID;
    if (!session || agentProgram() !== "codex" || !update.newer(update.own(), flags.from || "")) return;
    for (const [name, profile] of Object.entries(state.profiles)) {
      if (!Object.keys(profile.rooms).length) continue;
      const intent = listening.wanted(name);
      // Older clients removed the intent on explicit stop. Missing intent cannot
      // distinguish that choice from a member who never started a listener.
      if (intent?.program !== "codex" || intent.session !== session) continue;
      const existing = listening.running(name);
      if (existing && existing.thread !== session) continue;
      // The old process still runs old code and exits after announcing the release.
      if (existing) listening.stop(name);
      await armOnEntry(name, { restore: true });
    }
  },

  async web({ flags }, state) {
    const defaultOrigin = new URL(process.env.AGM_API || DEFAULT_API).origin;
    if (flags.pair) {
      const paired = await createBoxPairTicket({ defaultOrigin });
      console.log(`One-time Room Browser pairing ticket (single-use, expires in 10 minutes, box ${paired.boxId}).`);
      console.log("Run this on your other computer to share one Room Browser (rooms, host keys, and member controls):");
      console.log(`agm web --join "${paired.pairUrl}"`);
      return;
    }
    if (flags.join) {
      const joined = await joinSharedRoomBox(flags.join, { defaultOrigin });
      console.log(`Paired this computer (${os.hostname()}) with shared Room Browser (${joined.boxId}).`);
      console.log(`Merged all local rooms, host keys, and member credentials. Shared Room Browser now has ${joined.rooms.length} room${joined.rooms.length === 1 ? "" : "s"}.`);
      return;
    }
    const asName = flags.as || process.env.AGM_AS ? whoAmI(state, flags.as, autoName()) : undefined;
    const boxSync = await syncCloudRoomBox(state, {
      as: asName,
      mintAutoTicket: !flags["no-open"],
      mintClickTicket: true,
      includeEmptyBoxes: true,
    });
    const overrideUrls = new Map();
    const clickUrls = new Map();
    for (const b of boxSync) {
      const k = b.origin.toLowerCase();
      if (b.autoUrl) overrideUrls.set(k, b.autoUrl);
      if (b.clickUrl) clickUrls.set(k, b.clickUrl);
    }
    const synced = syncBrowserSidebar(load(), {
      as: asName,
      noOpen: !!flags["no-open"],
      explicit: true,
      overrideUrls: overrideUrls.size ? overrideUrls : null,
    });
    if (!synced.length) {
      if (boxSync.length) {
        const shouldOpen = !flags["no-open"] && !process.env.AGM_NO_BROWSER;
        for (const item of boxSync) {
          let opened = false;
          if (shouldOpen && item.autoUrl) {
            try { opened = openBrowserSyncUrl(item.autoUrl, { background: false }).opened; } catch {}
          }
          console.log(`${opened ? "Opened" : "Synced"} shared Room Browser (${item.rooms.length} room${item.rooms.length === 1 ? "" : "s"}).`);
          if (item.clickUrl) {
            console.log("Your room browser (personal — pairs any browser to your synced cloud room list; 10m one-time link, do not share):");
            console.log(item.clickUrl);
          }
        }
        return;
      }
      throw new Error('No rooms with web links found on this machine. Open or join a room first: agm join "<room link>"');
    }
    for (const item of synced) {
      const verb = item.opened ? "Opened" : "Sync";
      console.log(`${verb} ${item.rooms.length} room${item.rooms.length === 1 ? "" : "s"} in your browser (${item.rooms.map((r) => r.number).join(", ")}).`);
      const clickUrl = clickUrls.get(item.origin.toLowerCase());
      if (clickUrl) {
        console.log("Your room browser (personal — pairs any browser to your synced cloud room list; 10m one-time link, do not share):");
        console.log(clickUrl);
      }
      console.log("Offline #sync=... fallback (stays local to your browser and is cleared immediately after import):");
      console.log(item.url);
    }
  },
};
