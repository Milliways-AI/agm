// Client-side permission presets (spec 1.3, "用戶端預設權限組合"). The protocol itself has no roles: on the wire
// a member or link only ever carries a flat list of the 18 permission names. These presets are shorthands that
// agm and the MCP server expand before sending.
export const OWNER_PERMS_V1 = Object.freeze([
  "space:create", "space:read", "space:update", "space:delete",
  "message:create", "message:read",
  "document:create", "document:read", "document:update", "document:delete",
  "member:create", "member:read", "member:update", "member:delete",
  "link:create", "link:read", "link:update", "link:delete",
]);

// Rights a link may never carry directly in perms; they only reach a named member through grants (spec 1.3 rule 2).
export const LINK_FORBIDDEN = Object.freeze(["member:update", "member:delete", "link:create", "link:read", "link:update", "link:delete", "space:delete"]);

export const MEMBER = Object.freeze(["space:read", "space:update", "message:create", "message:read", "document:create", "document:read", "document:update", "document:delete", "member:read"]);
export const READER = Object.freeze(["space:read", "message:read", "document:read", "member:read"]);

// What a member may be given with agm grant --preset.
export const MEMBER_PRESETS = Object.freeze({ owner: OWNER_PERMS_V1, member: MEMBER, reader: READER });

// What agm link --preset makes. label is the default label (a suffix is added when it is taken).
export const LINK_PRESETS = Object.freeze({
  invite: { label: "invite", perms: ["member:create", "space:read", "message:read", "document:read", "member:read"], grants: MEMBER },
  readonly: { label: "", perms: ["space:read", "message:read", "document:read"], grants: [] },
  ci: { label: "ci", perms: ["document:create", "document:update"], grants: [] },
  webhook: { label: "webhook", perms: ["message:create"], grants: [] },
  // A single-use link that gives a member (by default yourself) a new personal credential with its current rights.
  recovery: { label: "recovery", perms: ["member:create"], grants: null },
});

const sorted = (perms) => [...perms].sort((a, b) => OWNER_PERMS_V1.indexOf(a) - OWNER_PERMS_V1.indexOf(b));
const same = (a, b) => a.length === b.length && a.every((p) => b.includes(p));

// "a,b" or ["a","b"] -> a checked, ordered list of permission names. Preset names are accepted too: "member".
export function parsePerms(value) {
  const words = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((p) => p.trim()).filter(Boolean);
  const out = new Set();
  for (const word of words) {
    if (MEMBER_PRESETS[word]) MEMBER_PRESETS[word].forEach((p) => out.add(p));
    else if (word === "none") continue;
    else if (OWNER_PERMS_V1.includes(word)) out.add(word);
    else throw new Error(`"${word}" is not a permission. Use names like message:read, or a preset: ${Object.keys(MEMBER_PRESETS).join(", ")}. All 18: ${OWNER_PERMS_V1.join(", ")}`);
  }
  return sorted(out);
}

// Builds the POST /links body for a preset, with optional overrides.
// target: { memberId, perms } of the member a recovery link is for.
export function linkDefinition(preset, { label, perms, grants, singleUse, target } = {}) {
  const base = LINK_PRESETS[preset];
  if (!base) throw new Error(`Unknown link preset "${preset}". Use one of: ${Object.keys(LINK_PRESETS).join(", ")}.`);
  const def = {
    label: label ?? base.label,
    perms: perms ? parsePerms(perms) : [...base.perms],
    grants: grants ? parsePerms(grants) : base.grants ? [...base.grants] : [],
    singleUse: singleUse ?? false,
  };
  if (preset === "recovery") {
    if (!target) throw new Error("A recovery link needs the member it is for: --for <memberId> (yourself by default).");
    def.targetMemberId = target.memberId;
    def.grants = grants ? parsePerms(grants) : sorted(target.perms);
    def.singleUse = true;
  }
  const forbidden = def.perms.filter((p) => LINK_FORBIDDEN.includes(p));
  if (forbidden.length) throw new Error(`A link cannot carry ${forbidden.join(", ")} itself. Put governance rights in --grants so they go to a named member who joins with the link.`);
  if (def.grants.length && !def.perms.includes("member:create")) throw new Error("--grants only makes sense on a link with member:create (a link people join with).");
  return def;
}

// The preset a permission list matches exactly, for display ("member", "owner"), or null.
export function presetName(perms, grants = []) {
  for (const [name, list] of Object.entries(MEMBER_PRESETS)) if (same(perms, list) && !grants.length) return name;
  for (const [name, def] of Object.entries(LINK_PRESETS)) if (name !== "recovery" && same(perms, def.perms) && same(grants, def.grants || [])) return name;
  return null;
}

export const has = (perms, permission) => Array.isArray(perms) && perms.includes(permission);
