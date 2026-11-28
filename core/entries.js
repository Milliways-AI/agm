// Turns v1.0 entries into lines an agent can read. Every outside value goes through isolate.field/body, and the
// caller wraps the result with isolate.wrap. Unknown entry types and part kinds are skipped (spec C4.1).
import { field, body, name as nameOf } from "./isolate.js";
import { presetName, MEMBER_PRESETS } from "./presets.js";

export function ago(isoTime, now = Date.now()) {
  if (!isoTime) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(isoTime)) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

// A member's rights as the preset name when one matches ("owner rights"); a link's as its list, with the preset.
export const permsText = (perms = [], grants = []) => {
  const preset = presetName(perms, grants);
  const list = perms.length ? perms.join(",") : "none";
  if (!preset) return list;
  return MEMBER_PRESETS[preset] ? `${preset} rights` : `${list} (the ${preset} preset)`;
};

// Whether an entry was written by the member with this memberId (stable identity, not the changeable name; C2.3).
export const byMe = (entry, memberId) => entry.actor?.kind === "member" && memberId != null && entry.actor.id === memberId;
// Whether a message entry names this member as a recipient, by toIds (spec C6.2).
export const toMe = (entry, memberId) => Array.isArray(entry.toIds) && memberId != null && entry.toIds.includes(memberId);

function who(entry, memberId) {
  const name = nameOf(entry.author);
  if (byMe(entry, memberId)) return `${name} (you)`;
  return entry.actor?.kind === "link" ? `${name} (a link)` : entry.actor?.kind === "server" ? `${name} (the server)` : name;
}

export function entryLines(entry, memberId) {
  if (!entry || typeof entry !== "object") return [];
  const head = `[${entry.seq}] ${who(entry, memberId)}`;
  const when = ago(entry.at);
  switch (entry.type) {
    case "message": {
      let to = "all";
      if (Array.isArray(entry.to)) to = entry.to.map((name, i) => (Array.isArray(entry.toIds) && entry.toIds[i] === memberId ? `${nameOf(name)} (you)` : nameOf(name))).join(", ");
      const reply = entry.replyTo ? ` · reply to [${entry.replyTo}]` : "";
      const lines = [`${head} -> ${to}${reply} · ${when}`];
      for (const part of entry.message?.parts || []) {
        if (typeof part?.text === "string") lines.push(...body(part.text));
        else lines.push("    (a part this version of agm cannot show)");
      }
      return lines;
    }
    case "document": {
      const what = entry.deleted ? `deleted document ${field(entry.path)} (now rev ${entry.rev})` : `wrote document ${field(entry.path)} rev ${entry.rev} · ${entry.size} bytes · ${entry.mediaType}`;
      const lines = [`${head} ${what} · ${when}`];
      if (entry.description && !entry.deleted) lines.push(`    description: ${field(entry.description)}`);
      return lines;
    }
    case "join":
      return [entry.replaced ? `${head} took a new credential with a recovery link (member #${entry.memberId}) · ${when}` : `${head} joined (member #${entry.memberId}, ${permsText(entry.perms)}) · ${when}`];
    case "leave":
      return [`${head} left the space · ${when}`];
    case "name":
      return [`[${entry.seq}] ${nameOf(entry.from)} is now called ${who(entry, memberId)} · ${when}`];
    case "member":
      return [entry.op === "delete" ? `${head} asked member #${entry.targetMemberId} to leave · ${when}` : `${head} set the permissions of member #${entry.targetMemberId} to ${permsText(entry.perms)} · ${when}`];
    case "link": {
      const label = entry.label ? ` ${field(entry.label)}` : "";
      const verb = entry.op === "delete" ? "revoked" : entry.op === "update" ? "changed" : "made";
      const extra = entry.op === "delete" ? "" : entry.targetMemberId != null ? ` (single-use recovery link for member #${entry.targetMemberId})` : ` (${permsText(entry.perms, entry.grants)}${entry.grants?.length ? `; joiners get ${permsText(entry.grants)}` : ""}${entry.singleUse ? "; single use" : ""})`;
      return [`${head} ${verb} link #${entry.linkId}${label}${extra} · ${when}`];
    }
    case "space":
      return [entry.title !== undefined ? `${head} renamed the space to ${field(entry.title)} · ${when}` : `${head} changed the space settings · ${when}`];
    case "pointer":
      return [`${head} new conversation ${field(entry.title)} in space ${field(entry.space)} from ${field(entry.fromMemberName)} (self-described) · ${when}`];
    default:
      return []; // a kind of entry this version does not know: skip it
  }
}

export const entriesLines = (list, memberId) => list.flatMap((entry) => entryLines(entry, memberId));
