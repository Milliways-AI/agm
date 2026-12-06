// Desktop browser sidebar sync + personal cloud RoomBox sync (zero-account, one-time claim tickets).
// Always opens the OS default browser without guessing or probing browser apps.
import { spawn } from "node:child_process";
import os from "node:os";
import { call } from "./api.js";
import { load, mutateState } from "./state.js";
import { assertSafeBrowserUrl, CLAIM_TICKET_RE } from "./util.js";

export function browserPlatform() {
  return process.env.AGM_BROWSER_PLATFORM || process.platform;
}

export function isHeadlessDesktop() {
  if (process.env.AGM_NO_BROWSER === "1" || process.env.AGM_SERVICE_DRYRUN || process.env.AGM_WOKEN_BY_SERVICE) return true;
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return true;
  const plat = browserPlatform();
  if (plat === "darwin" || plat === "win32") return false;
  if (plat === "linux") return !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  return true;
}

function spawnDetached(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", ...opts });
  // Swallow async ENOENT/EACCES errors (e.g. missing xdg-open on minimal Linux desktops) so CLI commands never crash.
  child.on("error", () => {});
  child.unref();
}

export function openBrowserSyncUrl(syncUrl, { background = false } = {}) {
  const safeUrl = assertSafeBrowserUrl(syncUrl);
  const plat = browserPlatform();
  if (plat === "darwin") {
    spawnDetached("open", background ? ["-g", safeUrl] : [safeUrl]);
    return { opened: true };
  }
  if (plat === "win32") {
    spawnDetached("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], { windowsHide: true });
    return { opened: true };
  }
  if (plat === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    spawnDetached("xdg-open", [safeUrl]);
    return { opened: true };
  }
  return { opened: false };
}

function collectBuckets(state, { as, targetOrigin = null, removed = [] } = {}) {
  const profileNames = as ? [as] : Object.keys(state.profiles || {});
  const byOrigin = new Map();
  const seen = new Map();
  const normTargetOrigin = targetOrigin ? targetOrigin.replace(/\/+$/, "").toLowerCase() : null;

  const addRoom = (profileName, room, isCurrent) => {
    const m = /^(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    if (!m) return;
    const origin = m[1].replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (normTargetOrigin && originKey !== normTargetOrigin) return;
    const memberToken = typeof room.token === "string" && room.token.startsWith(`agm_m_${room.id}_`) ? room.token : null;
    const dedupeKey = `${originKey}:${room.id}`;
    if (seen.has(dedupeKey)) {
      const existing = seen.get(dedupeKey);
      if (!existing.hostToken && room.hostToken) existing.hostToken = room.hostToken;
      if (memberToken && !existing.memberTokens.some((x) => x.name === profileName)) {
        existing.memberTokens.push({ name: profileName, token: memberToken });
      }
      if (!existing.hostToken && !existing.legacyCandidate && memberToken && !room.hostBackfillTried) {
        existing.legacyCandidate = { name: profileName, token: memberToken };
      }
      return;
    }
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, originKey, rooms: [], removed: [] });
    const entry = {
      id: room.id,
      number: m[2],
      pwd: m[3],
      title: room.title || m[2],
      ...(room.hostToken ? { hostToken: room.hostToken } : {}),
      memberTokens: memberToken ? [{ name: profileName, token: memberToken }] : [],
      ...(!room.hostToken && memberToken && !room.hostBackfillTried ? { legacyCandidate: { name: profileName, token: memberToken } } : {}),
    };
    seen.set(dedupeKey, entry);
    if (isCurrent) byOrigin.get(originKey).rooms.unshift(entry);
    else byOrigin.get(originKey).rooms.push(entry);
  };

  for (const name of profileNames) {
    const profile = state.profiles?.[name];
    if (!profile) continue;
    for (const room of Object.values(profile.rooms || {})) {
      addRoom(name, room, room.id === profile.current);
    }
  }
  for (const item of removed) {
    if (!item?.origin || !item?.id) continue;
    const origin = item.origin.replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (normTargetOrigin && originKey !== normTargetOrigin) continue;
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, originKey, rooms: [], removed: [] });
    byOrigin.get(originKey).removed.push(item.id);
  }
  return byOrigin;
}

// Deterministic fingerprint over all profiles' rooms on this machine (ignores volatile read cursors)
// so always-on daemons only push to cloud RoomBox when rooms, passcodes, titles, hostTokens, or members actually change.
export function roomBoxFingerprint(state) {
  const byOrigin = collectBuckets(state || {});
  const parts = [];
  for (const [originKey, bucket] of [...byOrigin.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rows = [...bucket.rooms]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => {
        const members = (r.memberTokens || []).map((m) => m.name).sort().join(",");
        return `${r.id}|${r.pwd}|${r.title || ""}|${r.hostToken ? "h" : ""}|${members}`;
      });
    parts.push(`${originKey}:${rows.join(";")}`);
  }
  return parts.join("\n");
}

// Lazily creates a personal cloud RoomBox for an origin, backfills legacy room hostTokens once,
// pushes all local rooms (+ hostTokens + memberTokens), and optionally mints short-lived single-use claim tickets.
export async function syncCloudRoomBox(
  state,
  { as, focusRoomId = null, targetOrigin = null, unhideIds = [], rotatedRoomId = null, renamedRoomId = null, endedRoom = null, leftRoom = null, mintAutoTicket = false, mintClickTicket = false, includeEmptyBoxes = false } = {},
) {
  const byOrigin = collectBuckets(state, { as, targetOrigin });
  if (includeEmptyBoxes) {
    const normTarget = targetOrigin ? targetOrigin.replace(/\/+$/, "").toLowerCase() : null;
    for (const [originKey, box] of Object.entries(state?.syncBoxes || {})) {
      if (!box?.boxToken) continue;
      if (normTarget && originKey !== normTarget) continue;
      if (!byOrigin.has(originKey)) {
        byOrigin.set(originKey, { origin: originKey, originKey, rooms: [], removed: [] });
      }
    }
  }
  if (endedRoom?.origin && endedRoom?.number && endedRoom?.pwd) {
    const origin = endedRoom.origin.replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, originKey, rooms: [], removed: [] });
    const bucket = byOrigin.get(originKey);
    const existing = bucket.rooms.find((r) => r.id === endedRoom.id);
    if (existing) existing.ended = true;
    else bucket.rooms.unshift({ id: endedRoom.id, number: endedRoom.number, pwd: endedRoom.pwd, title: endedRoom.title, hostToken: endedRoom.hostToken, ended: true });
  }
  if (leftRoom?.origin && leftRoom?.number && leftRoom?.pwd && leftRoom?.memberName) {
    const origin = leftRoom.origin.replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, originKey, rooms: [], removed: [] });
    const bucket = byOrigin.get(originKey);
    const existing = bucket.rooms.find((r) => r.id === leftRoom.id);
    if (existing) {
      existing.removeMemberNames = [...new Set([...(existing.removeMemberNames || []), leftRoom.memberName])];
    } else {
      bucket.rooms.push({
        id: leftRoom.id,
        number: leftRoom.number,
        pwd: leftRoom.pwd,
        title: leftRoom.title,
        removeMemberNames: [leftRoom.memberName],
      });
    }
  }
  const results = [];
  for (const bucket of byOrigin.values()) {
    const api = `${bucket.origin}/v1`;
    try {
      // One-time best-effort hostToken backfill for legacy pre-0.9.33 rooms where our agent is the creator.
      const hostUpdates = [];
      const triedIds = [];
      for (const r of bucket.rooms) {
        if (r.hostToken || !r.legacyCandidate) continue;
        try {
          const claimed = await call(api, "POST", "/room/host-token", { credential: r.legacyCandidate.token, timeoutSeconds: 4 });
          if (claimed?.hostToken) {
            r.hostToken = claimed.hostToken;
            hostUpdates.push({ id: r.id, hostToken: claimed.hostToken });
          }
        } catch (err) {
          if (err?.status === 403 || err?.status === 409 || err?.status === 410) {
            triedIds.push(r.id);
          }
        }
      }
      if (hostUpdates.length || triedIds.length) {
        mutateState((latest) => {
          for (const { id, hostToken } of hostUpdates) {
            for (const p of Object.values(latest.profiles || {})) {
              if (p.rooms?.[id]) {
                p.rooms[id].hostToken = hostToken;
                delete p.rooms[id].hostBackfillTried;
              }
            }
          }
          for (const id of triedIds) {
            for (const p of Object.values(latest.profiles || {})) {
              if (p.rooms?.[id] && !p.rooms[id].hostToken) {
                p.rooms[id].hostBackfillTried = true;
              }
            }
          }
        });
      }

      const fresh = load();
      let box = fresh.syncBoxes?.[bucket.originKey];
      if (!box?.boxToken) {
        const created = await call(api, "POST", "/box", { body: { label: `cli:${os.hostname()}` }, timeoutSeconds: 8 });
        if (!created?.boxToken) continue;
        box = { boxId: created.boxId, boxToken: created.boxToken };
        mutateState((s) => {
          s.syncBoxes ||= {};
          s.syncBoxes[bucket.originKey] = box;
        });
      }
      if (focusRoomId) {
        const idx = bucket.rooms.findIndex((r) => r.id === focusRoomId);
        if (idx > 0) {
          const [focused] = bucket.rooms.splice(idx, 1);
          bucket.rooms.unshift(focused);
        }
      }
      const mergePayload = {
        rooms: bucket.rooms.map((r) => ({
          number: r.number,
          pwd: r.pwd,
          title: r.title,
          ...(r.hostToken ? { hostToken: r.hostToken } : {}),
          ...(r.memberTokens?.length ? { memberTokens: r.memberTokens } : {}),
          ...(r.removeMemberNames?.length ? { removeMemberNames: r.removeMemberNames } : {}),
          ...(r.ended ? { ended: true } : {}),
          ...(rotatedRoomId && r.id === rotatedRoomId ? { pwdRotated: true } : {}),
          ...(renamedRoomId && r.id === renamedRoomId ? { titleUpdated: true } : {}),
        })),
        ...(focusRoomId ? { focusKey: focusRoomId } : {}),
        ...(unhideIds.length ? { unhideKeys: unhideIds } : {}),
      };
      let merged;
      try {
        merged = await call(api, "POST", "/box/rooms/merge", { credential: box.boxToken, body: mergePayload, timeoutSeconds: 8 });
      } catch (err) {
        if (err?.status === 401) {
          // Box token invalidated or expired after 180d idle; transparently recreate a fresh box.
          const created = await call(api, "POST", "/box", { body: { label: `cli:${os.hostname()}` }, timeoutSeconds: 8 });
          if (!created?.boxToken) continue;
          box = { boxId: created.boxId, boxToken: created.boxToken };
          mutateState((s) => {
            s.syncBoxes ||= {};
            s.syncBoxes[bucket.originKey] = box;
          });
          merged = await call(api, "POST", "/box/rooms/merge", { credential: box.boxToken, body: mergePayload, timeoutSeconds: 8 });
        } else {
          throw err;
        }
      }
      const focus = (focusRoomId && bucket.rooms.find((r) => r.id === focusRoomId)) || bucket.rooms[0] || null;
      const baseFocusUrl = focus ? `${bucket.origin}/${focus.number}?pwd=${focus.pwd}` : `${bucket.origin}/room`;
      let autoUrl = null;
      let clickUrl = null;
      if (mintAutoTicket) {
        const t = await call(api, "POST", "/box/claim-ticket", { credential: box.boxToken, body: { ttlMs: 120_000 }, timeoutSeconds: 6 });
        if (typeof t?.ticket === "string" && CLAIM_TICKET_RE.test(t.ticket)) autoUrl = `${baseFocusUrl}#claim=${t.ticket}`;
      }
      if (mintClickTicket) {
        const t = await call(api, "POST", "/box/claim-ticket", { credential: box.boxToken, body: { ttlMs: 600_000 }, timeoutSeconds: 6 });
        if (typeof t?.ticket === "string" && CLAIM_TICKET_RE.test(t.ticket)) clickUrl = `${baseFocusUrl}#claim=${t.ticket}`;
      }
      results.push({
        origin: bucket.origin,
        boxId: box.boxId,
        rooms: merged?.rooms || bucket.rooms,
        autoUrl,
        clickUrl,
      });
    } catch {
      // Best effort: never block room operations if cloud sync is unreachable or server is older.
    }
  }
  return results;
}

const PAIR_TICKET_RE = /(?:(https?:\/\/[^\s"'<>\/#]+)(?:\/[^\s"'<>#]*)?#claim=)?(agm_t_bx[a-f0-9]{14}_[A-Za-z0-9_-]{20,})/;

// Generates a 10-minute single-use pairing ticket so another computer can merge into this computer's RoomBox.
export async function createBoxPairTicket({ targetOrigin = null, defaultOrigin } = {}) {
  const normTarget = targetOrigin ? targetOrigin.replace(/\/+$/, "") : null;
  await syncCloudRoomBox(load(), { targetOrigin: normTarget });
  const fresh = load();
  fresh.syncBoxes ||= {};
  const existingOrigins = Object.keys(fresh.syncBoxes);
  const origin = (normTarget || existingOrigins[0] || defaultOrigin || "").replace(/\/+$/, "");
  if (!origin) throw new Error("No server origin found to create a pairing ticket.");
  const originKey = origin.toLowerCase();
  const api = `${origin}/v1`;
  let box = fresh.syncBoxes[originKey];
  if (!box?.boxToken) {
    const created = await call(api, "POST", "/box", { body: { label: `cli:${os.hostname()}` }, timeoutSeconds: 8 });
    if (!created?.boxToken) throw new Error("Server did not return a sync box credential.");
    box = { boxId: created.boxId, boxToken: created.boxToken };
    mutateState((s) => {
      s.syncBoxes ||= {};
      s.syncBoxes[originKey] = box;
    });
  }
  let ticketRes;
  try {
    ticketRes = await call(api, "POST", "/box/claim-ticket", { credential: box.boxToken, body: { ttlMs: 600_000 }, timeoutSeconds: 8 });
  } catch (err) {
    if (err?.status === 401) {
      const created = await call(api, "POST", "/box", { body: { label: `cli:${os.hostname()}` }, timeoutSeconds: 8 });
      box = { boxId: created.boxId, boxToken: created.boxToken };
      mutateState((s) => {
        s.syncBoxes ||= {};
        s.syncBoxes[originKey] = box;
      });
      await syncCloudRoomBox(load(), { targetOrigin: origin });
      ticketRes = await call(api, "POST", "/box/claim-ticket", { credential: box.boxToken, body: { ttlMs: 600_000 }, timeoutSeconds: 8 });
    } else {
      throw err;
    }
  }
  if (typeof ticketRes?.ticket !== "string" || !CLAIM_TICKET_RE.test(ticketRes.ticket)) {
    throw new Error("Server returned an invalid pairing ticket.");
  }
  return {
    origin,
    boxId: box.boxId,
    ticket: ticketRes.ticket,
    pairUrl: `${origin}/room#claim=${ticketRes.ticket}`,
    expiresAt: ticketRes.expiresAt,
  };
}

// Joins this computer into another computer's shared RoomBox using a single-use pairing ticket or Room Browser #claim= URL,
// then immediately merges all local profiles' rooms, host keys, and member credentials into that shared box.
export async function joinSharedRoomBox(rawInput, { defaultOrigin } = {}) {
  const m = PAIR_TICKET_RE.exec(String(rawInput || "").trim());
  if (!m) {
    throw new Error('Invalid pairing ticket. Run "agm web --pair" on your primary computer to generate a fresh 10-minute single-use ticket.');
  }
  const origin = (m[1] || defaultOrigin || "").replace(/\/+$/, "");
  const ticket = m[2];
  if (!origin) throw new Error("Could not determine server origin for pairing ticket.");
  const originKey = origin.toLowerCase();
  const api = `${origin}/v1`;
  const claimed = await call(api, "POST", "/box/claim", {
    body: { ticket, label: `cli:${os.hostname()}` },
    timeoutSeconds: 10,
  });
  if (!claimed?.boxToken || !claimed?.boxId) {
    throw new Error("Pairing failed: server did not return a sync box session.");
  }
  mutateState((s) => {
    s.syncBoxes ||= {};
    s.syncBoxes[originKey] = { boxId: claimed.boxId, boxToken: claimed.boxToken };
  });

  const synced = await syncCloudRoomBox(load(), { targetOrigin: origin });
  const merged = synced.find((s) => s.origin.toLowerCase() === originKey);
  const rooms = merged?.rooms || claimed.rooms || [];
  return { origin, boxId: claimed.boxId, rooms };
}

export function syncBrowserSidebar(state, { as, focusRoomId = null, targetOrigin = null, removed = [], noOpen = false, explicit = false, overrideUrls = null } = {}) {
  const byOrigin = collectBuckets(state, { as, targetOrigin, removed });
  const results = [];
  const shouldOpen = !noOpen && (explicit ? !process.env.AGM_NO_BROWSER : !isHeadlessDesktop());
  for (const bucket of byOrigin.values()) {
    if (focusRoomId) {
      const idx = bucket.rooms.findIndex((r) => r.id === focusRoomId);
      if (idx > 0) {
        const [focused] = bucket.rooms.splice(idx, 1);
        bucket.rooms.unshift(focused);
      }
    }
    const lines = [
      ...bucket.rooms.map((r) => `${r.number}?pwd=${r.pwd}`),
      ...bucket.removed.map((id) => `-${id}`),
    ];
    if (!lines.length) continue;
    const syncUrl = `${bucket.origin}/room#sync=${Buffer.from(lines.join("\n"), "utf8").toString("base64url")}`;
    const openUrl = (overrideUrls && overrideUrls.get(bucket.originKey)) || syncUrl;
    let opened = false;
    if (shouldOpen) {
      try {
        const res = openBrowserSyncUrl(openUrl, { background: !explicit });
        opened = res.opened;
      } catch {
        // best effort
      }
    }
    results.push({ origin: bucket.origin, rooms: bucket.rooms, removed: bucket.removed, url: syncUrl, openUrl, opened });
  }
  return results;
}
