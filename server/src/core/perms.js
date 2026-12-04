// Pure v1 authorization rules. Zero runtime or storage dependencies.
export class ProtocolError extends Error {
  constructor(status, code, message, extra = {}, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

export function deny(status, code, message, extra, headers) {
  throw new ProtocolError(status, code, message, extra, headers);
}

export const OWNER_PERMS_V1 = Object.freeze([
  "space:create", "space:read", "space:update", "space:delete",
  "message:create", "message:read",
  "document:create", "document:read", "document:update", "document:delete",
  "member:create", "member:read", "member:update", "member:delete",
  "link:create", "link:read", "link:update", "link:delete",
]);

export const PARTICIPANT_PERMS_V1 = Object.freeze([
  "space:read", "space:update",
  "message:create", "message:read",
  "document:create", "document:read", "document:update", "document:delete",
  "member:read",
]);

export const MAILBOX_VISITOR_PERMS_V1 = Object.freeze([
  "space:read",
  "message:create", "message:read",
  "document:create", "document:read", "document:update", "document:delete",
  "member:read",
]);

export const GOVERNANCE_WRITE = Object.freeze([
  "member:update", "member:delete", "link:create", "link:update", "link:delete", "space:delete",
]);

export const LINK_FORBIDDEN = Object.freeze([...GOVERNANCE_WRITE, "link:read"]);
export const ANYONE_PERMS = Object.freeze(["message:read", "document:read", "space:create"]);

export const subset = (values, ceiling) => values.every((p) => ceiling.includes(p));
export const samePerms = (a, b) => a.length === b.length && subset(a, b);

export function validatePerms(perms) {
  if (!Array.isArray(perms) || perms.some((p) => !OWNER_PERMS_V1.includes(p)) || new Set(perms).size !== perms.length) {
    deny(400, "bad_perms", "Use a unique array of the 18 v1 permission names; roles and wildcards are not permissions.");
  }
  return [...perms];
}

export function requirePerm(actor, permission) {
  if (!actor.perms.includes(permission)) deny(403, "forbidden", `This action requires ${permission}.`);
}

export function requireSubset(values, actor) {
  if (!subset(values, actor.perms)) deny(403, "forbidden", "Existing and proposed permissions must be within your own permissions.");
}

export function validateAnyone(actor, perms, enabled = false) {
  requirePerm(actor, "space:update");
  requirePerm(actor, "link:update");
  validatePerms(perms);
  if (!subset(perms, ANYONE_PERMS)) {
    deny(400, "bad_perms", "anyone only permits message:read, document:read and space:create.");
  }
  if (perms.length && !enabled) {
    deny(403, "feature_disabled", "Anonymous access is not enabled on this server.");
  }
}

export function validateLinkShape(link) {
  validatePerms(link.perms);
  validatePerms(link.grants);
  if (link.perms.some((p) => LINK_FORBIDDEN.includes(p))) {
    deny(400, "bad_perms", "Links cannot exercise governance permissions directly; grant them to a named member.");
  }
  if (!link.perms.includes("member:create") && link.grants.length) {
    deny(400, "bad_perms", "grants must be empty without member:create.");
  }
  if (typeof link.singleUse !== "boolean") {
    deny(400, "bad_request", "singleUse must be a boolean.");
  }
  if (link.human != null && !link.perms.includes("member:create")) {
    deny(400, "bad_request", "human attribution requires member:create on the link.");
  }
  if (
    link.targetMemberId != null &&
    (!Number.isSafeInteger(link.targetMemberId) || link.targetMemberId < 1 || !link.singleUse || !link.perms.includes("member:create"))
  ) {
    deny(400, "bad_request", "Recovery requires an active targetMemberId, member:create and singleUse: true.");
  }
}

export function validateRecovery(actor, link, target) {
  requirePerm(actor, "member:update");
  if (!target || target.status !== "active") deny(400, "bad_request", "Recovery requires an active target member.");
  requireSubset(target.perms, actor);
  if (!subset(link.grants, target.perms) || !subset(link.grants, actor.perms)) {
    deny(403, "forbidden", "Recovery grants must be within the target's and your current permissions.");
  }
}

export function authorizeLink(actor, operation, next, old = null, target = null, oldTarget = target) {
  requirePerm(actor, `link:${operation}`);
  if (old) requireSubset([...old.perms, ...old.grants], actor);
  if (operation === "delete") return;
  validateLinkShape(next);
  requireSubset([...next.perms, ...next.grants], actor);
  if (next.targetMemberId != null) validateRecovery(actor, next, target);
  if (old?.targetMemberId != null) validateRecovery(actor, old, oldTarget);
}

export function authorizeMember(actor, operation, target, perms) {
  requirePerm(actor, `member:${operation}`);
  if (actor.kind !== "member" || actor.id === target.memberId) {
    deny(403, "forbidden", "This endpoint changes other members; use members/me to rename or leave.");
  }
  requireSubset(target.perms, actor);
  if (operation === "update") requireSubset(validatePerms(perms), actor);
}

export function needsRevocation(link, memberId, newPerms) {
  return (
    link.revokedAt == null &&
    (link.targetMemberId === memberId ||
      ((link.grantActors ?? [link.createdBy]).includes(memberId) &&
        link.grants.some((p) => GOVERNANCE_WRITE.includes(p) && !newPerms.includes(p))))
  );
}

export function assertLastOwner(members, links) {
  const active = members.filter((m) => m.status === "active");
  const fullOwners = active.filter((m) => subset(OWNER_PERMS_V1, m.perms));
  if (fullOwners.length > 0) return;
  const activeRecoveryOwner = links.some(
    (l) => l.revokedAt == null && l.targetMemberId != null && subset(OWNER_PERMS_V1, l.grants),
  );
  if (!activeRecoveryOwner) {
    deny(409, "last_owner", "A space must keep at least one active owner with all 18 permissions. Delete the space instead if you want to close it.");
  }
}
