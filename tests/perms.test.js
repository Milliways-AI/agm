import test from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_PERMS_V1, LINK_FORBIDDEN, GOVERNANCE_WRITE, validatePerms, validateAnyone, validateLinkShape, authorizeLink, authorizeMember, assertLastOwner, needsRevocation } from '../server/src/perms.js';

const owner = { kind: 'member', id: 1, perms: [...OWNER_PERMS_V1] };
const target = { memberId: 2, status: 'active', perms: [...OWNER_PERMS_V1] };
const invitation = (extra = {}) => ({ label: 'invite', perms: ['member:create'], grants: ['message:read'], singleUse: false, targetMemberId: null, revokedAt: null, createdBy: 1, ...extra });
const error = (fn, code) => assert.throws(fn, (e) => e.code === code, code);

test('S2.1: fixed 18 unique cells; no implicit roles, wildcards or invalid actions', () => {
  assert.equal(OWNER_PERMS_V1.length, 18);
  assert.equal(new Set(OWNER_PERMS_V1).size, 18);
  assert.ok(Object.isFrozen(OWNER_PERMS_V1));
  for (const invalid of [null, {}, 'owner', ['owner'], ['*'], ['message:*'], ['message:update'], ['message:delete'], ['future:read'], ['space:read', 'space:read']]) error(() => validatePerms(invalid), 'bad_perms');
  assert.deepEqual(validatePerms([]), []);
});
for (const permission of LINK_FORBIDDEN) test(`S2.1: links cannot directly exercise ${permission}`, () => {
  error(() => validateLinkShape(invitation({ perms: [permission], grants: [] })), 'bad_perms');
  assert.doesNotThrow(() => authorizeLink(owner, 'create', invitation({ grants: [permission] })));
});
test('S2.2: grants without redemption capability are rejected', () => {
  error(() => validateLinkShape(invitation({ perms: ['message:read'] })), 'bad_perms');
  assert.doesNotThrow(() => validateLinkShape(invitation({ perms: [], grants: [] })));
});
for (const op of ['create', 'update', 'delete']) test(`S2.2: ${op} requires the specific gate`, () => {
  const actor = { ...owner, perms: owner.perms.filter((p) => p !== `link:${op}`) };
  error(() => authorizeLink(actor, op, invitation(), op === 'create' ? null : invitation()), 'forbidden');
});
for (const p of OWNER_PERMS_V1) test(`S2.2: old/new grants cannot exceed actor by ${p}`, () => {
  const actor = { ...owner, perms: owner.perms.filter((v) => v !== p) };
  const raised = invitation({ grants: [p] });
  error(() => authorizeLink(actor, 'create', raised), 'forbidden');
  error(() => authorizeLink(actor, 'update', invitation({ grants: [] }), raised), 'forbidden');
  error(() => authorizeLink(actor, 'delete', null, raised), 'forbidden');
});
test('S2.2: new and old direct permissions also participate in the closure', () => {
  const actor = { ...owner, perms: owner.perms.filter((p) => p !== 'document:read') };
  const raised = invitation({ perms: ['document:read'], grants: [] });
  for (const op of ['create', 'update', 'delete']) error(() => authorizeLink(actor, op, op === 'create' ? raised : invitation(), op === 'create' ? null : raised), 'forbidden');
});
test('S2.2: member changes check both sets, distinct actor and operation', () => {
  const actor = { ...owner, perms: ['member:update', 'member:delete', 'message:read'] };
  error(() => authorizeMember(actor, 'update', target, []), 'forbidden');
  error(() => authorizeMember(actor, 'delete', target), 'forbidden');
  const limited = { ...target, perms: ['message:read'] };
  error(() => authorizeMember(actor, 'update', limited, ['space:delete']), 'forbidden');
  error(() => authorizeMember(owner, 'update', { ...target, memberId: 1 }, []), 'forbidden');
  assert.doesNotThrow(() => authorizeMember(actor, 'update', limited, []));
  assert.doesNotThrow(() => authorizeMember(actor, 'delete', limited));
});
test('S2.3: anyone checks both gates, whitelist, then the release boundary', () => {
  for (const p of ['space:update', 'link:update']) error(() => validateAnyone({ perms: owner.perms.filter((v) => v !== p) }, []), 'forbidden');
  for (const invalid of [['member:read'], ['space:read'], ['message:create']]) error(() => validateAnyone(owner, invalid), 'bad_perms');
  for (const p of ['message:read', 'document:read', 'space:create']) error(() => validateAnyone(owner, [p]), 'feature_disabled');
  assert.doesNotThrow(() => validateAnyone(owner, []));
});
test('S2.4: recovery is explicit, single use, redeemable and bound to an active target', () => {
  const recovery = invitation({ targetMemberId: 2, singleUse: true, grants: [...OWNER_PERMS_V1] });
  assert.doesNotThrow(() => authorizeLink(owner, 'create', recovery, null, target));
  for (const shape of [{ singleUse: false }, { perms: [], grants: [] }, { targetMemberId: 0 }, { targetMemberId: '2' }]) error(() => authorizeLink(owner, 'create', { ...recovery, ...shape }, null, target), 'bad_request');
  for (const t of [null, { ...target, status: 'left' }, { ...target, status: 'removed' }]) error(() => authorizeLink(owner, 'create', recovery, null, t), 'bad_request');
});
test('S2.4: self-recovery never waives member:update; grants bounded by target and actor', () => {
  const recovery = invitation({ targetMemberId: 1, singleUse: true });
  error(() => authorizeLink({ ...owner, perms: ['link:create', 'member:create', 'message:read'] }, 'create', recovery, null, { memberId: 1, status: 'active', perms: ['message:read'] }), 'forbidden');
  error(() => authorizeLink(owner, 'create', recovery, null, { ...target, perms: [] }), 'forbidden');
  error(() => authorizeLink({ ...owner, perms: owner.perms.filter((p) => p !== 'space:delete') }, 'create', recovery, null, target), 'forbidden');
  error(() => authorizeLink({ ...owner, perms: owner.perms.filter((p) => p !== 'member:update') }, 'update', invitation(), recovery, null), 'forbidden');
});
test('S2.5: revocation cleanup is mandatory but limited to bound recovery or overbroad governance grants', () => {
  for (const p of GOVERNANCE_WRITE) assert.equal(needsRevocation(invitation({ grants: [p] }), 1, []), true);
  assert.equal(needsRevocation(invitation({ targetMemberId: 2, createdBy: 3 }), 2, []), true);
  assert.equal(needsRevocation(invitation(), 1, []), false);
  assert.equal(needsRevocation(invitation({ grants: ['link:read'] }), 1, []), false);
  assert.equal(needsRevocation(invitation({ createdBy: 3, grants: ['link:delete'] }), 1, []), false);
  assert.equal(needsRevocation(invitation({ grants: ['link:delete'], revokedAt: 'now' }), 1, []), false);
  // review P0-1: whoever widened grants is accountable too, not only the creator
  assert.equal(needsRevocation(invitation({ createdBy: 1, grantActors: [1, 3], grants: OWNER_PERMS_V1 }), 3, []), true);
  assert.equal(needsRevocation(invitation({ createdBy: 1, grantActors: [1, 3], grants: OWNER_PERMS_V1 }), 3, OWNER_PERMS_V1), false);
  assert.equal(needsRevocation(invitation({ createdBy: 3, grantActors: [1], grants: ['link:delete'] }), 3, []), false);
});
test('S2.5: exactly all 18 cells are required for owner survival', () => {
  assert.doesNotThrow(() => assertLastOwner([target], []));
  for (const p of OWNER_PERMS_V1) error(() => assertLastOwner([{ ...target, perms: target.perms.filter((v) => v !== p) }], []), 'last_owner');
  for (const status of ['left', 'removed']) error(() => assertLastOwner([{ ...target, status }], []), 'last_owner');
  error(() => assertLastOwner([{ ...target, perms: target.perms.slice(0, 9) }, { ...target, memberId: 3, perms: target.perms.slice(9) }], []), 'last_owner');
});
test('S2.5: only live, redeemable full-owner links can preserve governance', () => {
  const link = invitation({ grants: [...OWNER_PERMS_V1] });
  assert.doesNotThrow(() => assertLastOwner([], [link]));
  for (const patch of [{ revokedAt: 'now' }, { perms: [] }, { grants: owner.perms.slice(1) }, { targetMemberId: 2 }]) error(() => assertLastOwner([], [{ ...link, ...patch }]), 'last_owner');
  assert.doesNotThrow(() => assertLastOwner([target], [{ ...link, targetMemberId: 2, singleUse: true }]));
});

test('S2.4: detaching a recovery binding still checks its old target ceiling', () => {
  const actor = { ...owner, perms: ['link:update', 'member:update', 'member:create', 'message:read'] };
  const recovery = invitation({ targetMemberId: 2, singleUse: true });
  error(() => authorizeLink(actor, 'update', invitation(), recovery, null, target), 'forbidden');
  assert.doesNotThrow(() => authorizeLink(owner, 'update', invitation(), recovery, null, target));
});
