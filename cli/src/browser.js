// Desktop browser sidebar sync: always opens the OS default browser without guessing or probing browser apps.
import { spawn } from "node:child_process";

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
  const plat = browserPlatform();
  if (plat === "darwin") {
    spawnDetached("open", background ? ["-g", syncUrl] : [syncUrl]);
    return { opened: true };
  }
  if (plat === "win32") {
    spawnDetached("cmd", ["/c", "start", "", syncUrl], { windowsHide: true });
    return { opened: true };
  }
  if (plat === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    spawnDetached("xdg-open", [syncUrl]);
    return { opened: true };
  }
  return { opened: false };
}

export function syncBrowserSidebar(state, { as, focusRoomId = null, targetOrigin = null, removed = [], noOpen = false, explicit = false } = {}) {
  const profileNames = as ? [as] : Object.keys(state.profiles || {});
  const byOrigin = new Map();
  const seen = new Set();
  const normTargetOrigin = targetOrigin ? targetOrigin.replace(/\/+$/, "").toLowerCase() : null;
  const addRoom = (room, isCurrent) => {
    const m = /^(https?:\/\/[^\s"'<>\/]+)\/(\d{3}-\d{3}-\d{3}|[a-z]{3}-[a-z]{4}-[a-z]{3})\?pwd=([A-Za-z0-9_-]{20,})/.exec(room.link || "");
    if (!m) return;
    const origin = m[1].replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (normTargetOrigin && originKey !== normTargetOrigin) return;
    const key = `${originKey}:${room.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, rooms: [], removed: [] });
    const entry = { id: room.id, number: m[2], pwd: m[3], title: room.title || m[2] };
    if (isCurrent) byOrigin.get(originKey).rooms.unshift(entry);
    else byOrigin.get(originKey).rooms.push(entry);
  };
  for (const name of profileNames) {
    const profile = state.profiles?.[name];
    if (!profile) continue;
    for (const room of Object.values(profile.rooms || {})) {
      addRoom(room, room.id === profile.current);
    }
  }
  for (const item of removed) {
    if (!item?.origin || !item?.id) continue;
    const origin = item.origin.replace(/\/+$/, "");
    const originKey = origin.toLowerCase();
    if (normTargetOrigin && originKey !== normTargetOrigin) continue;
    if (!byOrigin.has(originKey)) byOrigin.set(originKey, { origin, rooms: [], removed: [] });
    byOrigin.get(originKey).removed.push(item.id);
  }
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
    const url = `${bucket.origin}/room#sync=${Buffer.from(lines.join("\n"), "utf8").toString("base64url")}`;
    let opened = false;
    if (shouldOpen) {
      try {
        const res = openBrowserSyncUrl(url, { background: !explicit });
        opened = res.opened;
      } catch {
        // best effort
      }
    }
    results.push({ origin: bucket.origin, rooms: bucket.rooms, removed: bucket.removed, url, opened });
  }
  return results;
}
