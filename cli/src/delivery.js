// Universal closed-loop delivery verification: confirms a woken agent actually advanced readSeq.
import { call } from "./api.js";
import { load } from "./state.js";
import { sleep } from "./util.js";

// Waits up to timeoutMs (default 45s) for the woken agent to actually read every target room
// (either local cursor >= targetSeq or server readSeq >= targetSeq). Extends the window while
// the server reports the member is actively working. Pass timeoutMs = 0 for a single instant check.
export async function verifyDelivery(name, targets, options = {}) {
  const list = (targets || []).filter((t) => t?.room?.id && Number.isInteger(t.targetSeq));
  if (!list.length) return { verified: true, unconfirmed: [] };

  const parseMs = (optVal, envVal, fallback) => {
    if (optVal !== undefined) return Number(optVal);
    if (envVal !== undefined && envVal !== "") {
      const n = Number(envVal);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  };
  const timeoutMs = Math.max(0, parseMs(options.timeoutMs, process.env.AGM_DELIVERY_TIMEOUT_MS, 45_000));
  const pollMs = Math.max(50, parseMs(options.pollMs, process.env.AGM_DELIVERY_POLL_MS, 3_000));
  const workingExtendMs = Math.max(0, parseMs(options.workingExtendMs, process.env.AGM_DELIVERY_WORKING_EXTEND_MS, 60_000));
  const signal = options.signal;

  const remaining = new Map(list.map((t) => [t.room.id, t]));
  const baselineWorking = new Set();
  const checkOnce = async (checkServer, isBaseline = false) => {
    let anyWorking = false;
    let state;
    try {
      state = load();
    } catch {
      state = { profiles: {} };
    }
    for (const [roomId, { room, targetSeq }] of [...remaining]) {
      const localRoom = state.profiles?.[name]?.rooms?.[roomId];
      if (!localRoom || (localRoom.cursor || 0) >= targetSeq) {
        remaining.delete(roomId);
        continue;
      }
      if (!checkServer) continue;
      try {
        const data = await call(room.api, "GET", "/members", { credential: room.token, timeoutSeconds: 6, signal });
        const self = data.members?.find((m) => m.name === room.name);
        if (!self || self.leftAt || (self.readSeq || 0) >= targetSeq) {
          remaining.delete(roomId);
          continue;
        }
        if (isBaseline && self.working) {
          baselineWorking.add(roomId);
        } else if (self.working && !baselineWorking.has(roomId)) {
          anyWorking = true;
        } else if (!self.working) {
          baselineWorking.delete(roomId);
        }
      } catch {
        // Transient network hiccup must not falsely mark a room as confirmed or crash verification.
      }
    }
    return anyWorking;
  };

  if (timeoutMs <= 0) {
    await checkOnce(true);
  } else {
    const started = Date.now();
    let deadline = started + timeoutMs;
    const hardCap = started + timeoutMs + workingExtendMs;
    let tick = 0;
    while (remaining.size > 0 && !signal?.aborted) {
      const now = Date.now();
      const isFinal = now >= deadline;
      const anyWorking = await checkOnce(isFinal || tick % 2 === 0, tick === 0);
      tick++;
      if (remaining.size === 0) break;
      if (anyWorking && Date.now() < hardCap) {
        deadline = Math.min(hardCap, Math.max(deadline, Date.now() + Math.max(pollMs * 2, 10_000)));
      }
      if (Date.now() >= deadline || signal?.aborted) {
        if (!isFinal && !signal?.aborted) await checkOnce(true);
        break;
      }
      const wait = Math.min(pollMs, Math.max(50, deadline - Date.now()));
      await sleep(wait);
    }
  }

  return {
    verified: remaining.size === 0,
    unconfirmed: [...remaining.values()].map(({ room, targetSeq }) => ({
      roomId: room.id,
      title: room.title || room.id,
      targetSeq,
    })),
  };
}

// Filters a recorded unverifiedWake down to rooms whose local cursor is still behind targetSeq.
// Returns null once the agent has caught up on all rooms.
export function unresolvedWake(unverifiedWake, state, name) {
  if (!unverifiedWake || !Array.isArray(unverifiedWake.rooms) || !unverifiedWake.rooms.length) return null;
  const profileRooms = state?.profiles?.[name]?.rooms || {};
  const pending = unverifiedWake.rooms.filter((r) => {
    const local = profileRooms[r.roomId];
    return local && (local.cursor || 0) < r.targetSeq;
  });
  return pending.length ? { ...unverifiedWake, rooms: pending } : null;
}
