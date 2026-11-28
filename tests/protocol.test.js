// HTTP-only v1 conformance suite. Does not import the server or access its DB.
// Start: cd server && npm ci && npx wrangler dev --port 8787 --local --var ROOMS_PER_HOUR:1000
// Run: node --test tests/perms.test.js tests/protocol.test.js
// AGM_TEST_API may select another local server. Source-limit tests supply distinct
// CF-Connecting-IP values to the LOCAL runtime; a real edge supplies that header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

const API = process.env.AGM_TEST_API || 'http://127.0.0.1:8787/v1';
const ORIGIN = new URL(API).origin;
const OWNER = ['space:create', 'space:read', 'space:update', 'space:delete', 'message:create', 'message:read', 'document:create', 'document:read', 'document:update', 'document:delete', 'member:create', 'member:read', 'member:update', 'member:delete', 'link:create', 'link:read', 'link:update', 'link:delete'];
const MEMBER = ['space:read', 'space:update', 'message:create', 'message:read', 'document:create', 'document:read', 'document:update', 'document:delete', 'member:read'];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let serial = 0;
const run = Math.floor(Math.random() * 250) + 1;
const nextSource = () => `198.${run}.${Math.floor(++serial / 250)}.${serial % 250 + 1}`;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const assertCode = (response, status, code) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data.error.code, code);
};
async function http(method, path, { credential, body, raw, headers = {}, source = nextSource() } = {}) {
  const response = await fetch(path.startsWith('http') ? path : API + path, {
    method, headers: { 'cf-connecting-ip': source, ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  let data;
  try { data = JSON.parse(buffer.toString('utf8')); } catch { data = null; }
  return { status: response.status, headers: response.headers, data, text: buffer.toString('utf8'), buffer };
}
async function space(extra = {}) {
  const response = await http('POST', '/spaces', { body: { name: 'amy-mac-claude', title: 'Conformance test', ...extra } });
  assert.equal(response.status, 201, response.text);
  const s = response.data;
  s.id = s.space.id;
  s.call = (method, path = '', options = {}) => http(method, `/spaces/${s.id}${path}`, { credential: s.token, ...options });
  s.say = (credential, text, extra = {}) => s.call('POST', '/messages', { credential, body: { message: { messageId: randomUUID(), parts: [{ text }] }, ...extra } });
  s.entries = async (credential = s.token, query = '') => {
    const r = await s.call('GET', `/entries?${query}`, { credential });
    assert.equal(r.status, 200, r.text);
    return r.data;
  };
  s.link = async (definition, credential = s.token) => {
    const r = await s.call('POST', '/links', { credential, body: definition });
    assert.equal(r.status, 201, r.text);
    return r.data;
  };
  s.join = async (token = s.links[0]?.token, name = 'bob-pc-codex') => {
    const r = await s.call('POST', '/members', { credential: token, body: { name } });
    assert.equal(r.status, 200, r.text);
    return r.data;
  };
  s.grant = async (perms, name = 'bob-pc-codex') => {
    const l = await s.link({ label: `join-${randomUUID().slice(0, 8)}`, perms: ['member:create'], grants: perms, singleUse: true });
    return s.join(l.token, name);
  };
  s.put = (path, content, headers = { 'if-none-match': '*' }, credential = s.token) => s.call('PUT', `/documents/${path}`, { credential, raw: content, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
  return s;
}

// S1: identities, atomic state, immutable history and hard deletion.
test('S1.1 / S4.3: anonymous creation, accurate capabilities, no default recovery', async () => {
  const info = await http('GET', '/info');
  assert.equal(info.status, 200);
  assert.equal(info.data.protocol, '1.0');
  assert.deepEqual(info.data.subjects, ['member', 'link']);
  assert.deepEqual(info.data.disabledFeatures, ['anyone', 'subspaces', 'multi_space_wait', 'public_pages']);
  for (const [key, value] of Object.entries({ documentBytes: 1048576, messageBytes: 65536, spaceDocumentsMax: 1000, spaceBytesMax: 104857600, waitSpaces: 50, waitSeconds: 50 })) assert.equal(info.data.limits[key], value);
  const s = await space({ readme: '# Read me' });
  assert.match(s.token, /^agm_c_\d{9}_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(s.member.perms, OWNER);
  assert.equal(s.member.memberId, 1);
  assert.equal(s.links.length, 1);
  assert.equal(s.links[0].targetMemberId, null);
  assert.match(s.links[0].token, /^agm_l_/);
  assert.equal(new URL(s.url).pathname, '/' + s.space.number);
  assert.ok(Date.parse(s.space.expiresAt) - Date.now() > 89 * 86400000);
  assert.equal((await s.call('GET', '/documents/README.md')).text, '# Read me');
  const log = await s.entries();
  assert.deepEqual(log.entries.map((e) => [e.seq, e.type]), [[1, 'join'], [2, 'link'], [3, 'document']]);
  assert.equal(log.entries[1].linkId, 2);
  const privateSpace = await space({ links: [] });
  assert.equal(privateSpace.links.length, 0);
  assert.equal(privateSpace.url, undefined);
});
test('S1.1: creation validates title, member name and JSON byte size', async () => {
  for (const name of ['amy', 'amy-claude', 'Amy-mac-claude', 'amy--claude', '-amy-mac-claude', 'amy-_pc-agent', 'amy-pc-.agent', 'x'.repeat(38) + '-b-c']) {
    assertCode(await http('POST', '/spaces', { body: { name, title: 'x' } }), 400, 'bad_name');
  }
  for (const title of ['', ' ', 'x'.repeat(201), 5]) assertCode(await http('POST', '/spaces', { body: { name: 'amy-mac-claude', title } }), 400, 'bad_request');
  assertCode(await http('POST', '/spaces', { raw: '{broken' }), 400, 'bad_request');
  assertCode(await http('POST', '/spaces', { body: { name: 'amy-mac-claude', title: 'x', readme: '中'.repeat(90000) } }), 413, 'too_large');
});
test('S1.2: server-authored identities, stable recipient IDs and gapless concurrent appends', async () => {
  const s = await space();
  const bob = await s.join();
  const sent = await s.say(bob.token, 'Not Amy', { author: s.member.name, actor: { kind: 'member', id: 1 }, to: [s.member.name] });
  assert.equal(sent.status, 201);
  await Promise.all([s.say(s.token, 'a'), s.say(bob.token, 'b'), s.say(s.token, 'c')]);
  const log = await s.entries();
  assert.deepEqual(log.entries.map((e) => e.seq), log.entries.map((_, i) => i + 1));
  const message = log.entries.find((e) => e.seq === sent.data.seq);
  assert.equal(message.author, bob.member.name);
  assert.deepEqual(message.actor, { kind: 'member', id: bob.member.memberId });
  assert.deepEqual(message.toIds, [1]);
  assert.equal(bob.member.memberId, log.entries.find((e) => e.type === 'join' && e.author === bob.member.name).seq);
});
test('S1.2 / S1.5: rename preserves identity, old authors, recipients, idempotency and reserved names', async () => {
  const s = await space();
  const bob = await s.join();
  const msg = { messageId: randomUUID(), parts: [{ text: 'once' }] };
  const sent = await s.say(bob.token, '', { message: msg });
  await s.say(s.token, 'Hi Bob', { to: [bob.member.name] });
  const before = (await s.entries()).entries;
  const renamed = await s.call('PATCH', '/members/me', { credential: bob.token, body: { name: 'bob-thinkpad-codex' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.member.memberId, bob.member.memberId);
  const log = (await s.entries()).entries;
  assert.deepEqual(log.slice(0, before.length), before);
  assert.equal(log.at(-1).author, 'bob-thinkpad-codex');
  assert.equal(log.at(-1).from, bob.member.name);
  const duplicate = await s.say(bob.token, '', { message: msg });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.seq, sent.data.seq);
  assertCode(await s.call('POST', '/members', { credential: s.links[0].token, body: { name: bob.member.name } }), 409, 'name_taken');
  assertCode(await s.call('PATCH', '/members/me', { credential: bob.token, body: { name: bob.member.name } }), 409, 'name_taken');
  assert.equal((await s.call('DELETE', '/members/me', { credential: bob.token })).status, 200);
  assertCode(await s.call('GET', '/entries', { credential: bob.token }), 401, 'unauthorized');
  assertCode(await s.call('POST', '/members', { credential: s.links[0].token, body: { name: 'bob-thinkpad-codex' } }), 409, 'name_taken');
  const back = await s.join(s.links[0].token, 'bob-thinkpad-codex-2');
  assert.notEqual(back.member.memberId, bob.member.memberId);
  const left = (await s.call('GET', '/members')).data.members.find((m) => m.memberId === bob.member.memberId);
  assert.equal(left.status, 'left');
  assert.ok(left.leftAt);
});
test('S1.4: only creation returns secrets; entries, members and link lists never contain them', async () => {
  const s = await space();
  const bob = await s.join();
  for (const path of ['', '/entries', '/members', '/links']) {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200);
    for (const token of [s.token, bob.token, s.links[0].token]) {
      assert.ok(!r.text.includes(token));
      assert.ok(!r.text.includes(token.split('_').slice(3).join('_')));
      assert.ok(!r.text.includes(sha(token)));
    }
    assert.doesNotMatch(r.text, /token_hash|tokenHash/);
  }
});
test('S1.6 / S3.3: hard-deleted, nonexistent, revoked, missing and mismatched credentials are indistinguishable', async () => {
  const s = await space();
  const other = await space();
  assert.equal((await s.call('DELETE')).status, 200);
  const deleted = await s.call('GET', '/entries');
  assertCode(deleted, 401, 'unauthorized');
  const variants = [
    await s.call('GET', '/links', { credential: s.links[0].token }),
    await other.call('GET', '/entries', { credential: s.token }),
    await other.call('GET', '/entries', { credential: null }),
    await other.call('GET', '/entries', { credential: other.token.slice(0, -1) + '!' }),
    await http('GET', '/spaces/000000000/entries', { credential: 'agm_c_000000000_' + 'A'.repeat(43) }),
  ];
  for (const r of variants) { assert.equal(r.status, 401); assert.equal(r.text, deleted.text); }
  assert.equal((await other.call('GET')).status, 200);
});
test('v1 deliberately rejects all v0.9 prefixes and routes, and accepts dashed space paths', async () => {
  const s = await space();
  for (const prefix of ['p', 'm', 'k', 'v']) assertCode(await s.call('GET', '/entries', { credential: s.token.replace('agm_c_', `agm_${prefix}_`) }), 401, 'unauthorized');
  assert.equal((await http('GET', `/spaces/${s.space.number}/entries`, { credential: s.token })).status, 200);
  assertCode(await http('GET', '/events', { credential: s.token }), 404, 'not_found');
  assertCode(await s.call('GET', '/messages'), 404, 'not_found');
  assertCode(await s.call('GET', '?token=' + s.token, { credential: null }), 401, 'unauthorized');
});

// S2: orthogonal authorization and closure across transactions.
test('S2.1: wire permissions are explicit, and links cannot exercise governance', async () => {
  const s = await space();
  for (const perms of [['owner'], ['*'], ['message:update'], ['message:delete'], ['member:update'], ['member:delete'], ['link:create'], ['link:read'], ['link:update'], ['link:delete'], ['space:delete']]) {
    assertCode(await s.call('POST', '/links', { body: { label: 'invalid', perms } }), 400, 'bad_perms');
  }
  assertCode(await s.call('POST', '/links', { body: { label: 'bad', perms: ['message:read'], grants: ['message:read'] } }), 400, 'bad_perms');
  assertCode(await s.call('POST', '/links', { body: { perms: ['message:create'] } }), 400, 'bad_name');
  assertCode(await s.call('POST', '/links', { body: { label: 'invite', perms: ['message:create'] } }), 409, 'name_taken');
  const bob = await s.join();
  assertCode(await s.call('GET', '/links', { credential: bob.token }), 403, 'forbidden');
  assertCode(await s.call('POST', '/links', { credential: bob.token, body: {} }), 403, 'forbidden');
  assertCode(await s.call('POST', '/members', { credential: s.token, body: { name: 'eve-pc-agent' } }), 403, 'forbidden');
});
test('S2.2: old/new link and member permissions cannot exceed the actor', async () => {
  const s = await space();
  const limited = await s.grant(['link:create', 'link:update', 'link:delete', 'member:create', 'member:update', 'member:delete', 'message:read']);
  const broad = await s.link({ label: 'broad', perms: ['member:create'], grants: OWNER });
  for (const [method, path, body] of [
    ['POST', '/links', { label: 'escape', perms: ['member:create'], grants: OWNER }],
    ['PATCH', `/links/${broad.link.linkId}`, { grants: [] }],
    ['DELETE', `/links/${broad.link.linkId}`, undefined],
    ['PATCH', '/members/1', { perms: [] }], ['DELETE', '/members/1', undefined],
  ]) assertCode(await s.call(method, path, { credential: limited.token, body }), 403, 'forbidden');
  const lesser = await s.grant(['message:read'], 'cat-pc-agent');
  assertCode(await s.call('PATCH', `/members/${lesser.member.memberId}`, { credential: limited.token, body: { perms: ['space:delete'] } }), 403, 'forbidden');
  assert.equal((await s.call('PATCH', `/members/${lesser.member.memberId}`, { credential: limited.token, body: { perms: [] } })).status, 200);
  assert.equal((await s.call('DELETE', `/members/${lesser.member.memberId}`, { credential: limited.token })).status, 200);
  assert.equal((await s.call('GET', '/members')).data.members.find((m) => m.memberId === lesser.member.memberId).status, 'removed');
  assertCode(await s.call('PATCH', '/members/1', { body: { perms: [] } }), 403, 'forbidden');
});
test('S2.2: redemption assigns exactly grants and revocation does not revoke already issued members', async () => {
  const s = await space();
  const invite = await s.link({ label: 'tiny', perms: ['member:create'], grants: ['message:create'] });
  const r = await s.call('POST', '/members', { credential: invite.token, body: { name: 'bob-pc-codex', perms: OWNER, grants: OWNER } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.member.perms, ['message:create']);
  assert.equal(r.data.space, undefined);
  assert.equal((await s.call('DELETE', `/links/${invite.link.linkId}`)).status, 200);
  assertCode(await s.call('POST', '/members', { credential: invite.token, body: { name: 'cat-pc-codex' } }), 401, 'unauthorized');
  assert.equal((await s.say(r.data.token, 'still here')).status, 201);
});
test('S2.3 / S6: anyone double gate, whitelist and all phase-two capabilities fail closed', async () => {
  const s = await space();
  const bob = await s.join();
  assertCode(await s.call('PATCH', '', { credential: bob.token, body: { anyone: [] } }), 403, 'forbidden');
  assertCode(await s.call('PATCH', '', { body: { anyone: ['member:read'] } }), 400, 'bad_perms');
  for (const p of ['message:read', 'document:read', 'space:create']) assertCode(await s.call('PATCH', '', { body: { anyone: [p] } }), 403, 'feature_disabled');
  assert.equal((await s.call('PATCH', '', { body: { anyone: [] } })).status, 200);
  assertCode(await s.call('PATCH', '', { body: { verify: 'https://example.com' } }), 403, 'feature_disabled');
  assertCode(await s.call('POST', '/spaces', { body: { name: 'eve-pc-codex' } }), 403, 'feature_disabled');
  assertCode(await http('POST', '/wait', { body: { wait: 1, spaces: [] } }), 403, 'feature_disabled');
  assertCode(await s.call('GET', '/entries', { credential: null }), 401, 'unauthorized');
});
test('S2.4: explicit recovery validates every gate and atomically rotates a stable member', async () => {
  const s = await space();
  const recovery = { label: 'recovery', perms: ['member:create'], grants: OWNER, targetMemberId: 1, singleUse: true };
  const bob = await s.join();
  assertCode(await s.call('POST', '/links', { credential: bob.token, body: { ...recovery, targetMemberId: bob.member.memberId, grants: MEMBER } }), 403, 'forbidden');
  assertCode(await s.call('POST', '/links', { body: { ...recovery, singleUse: false } }), 400, 'bad_request');
  assertCode(await s.call('POST', '/links', { body: { ...recovery, targetMemberId: 99999 } }), 400, 'bad_request');
  assertCode(await s.call('POST', '/links', { body: { ...recovery, targetMemberId: bob.member.memberId } }), 403, 'forbidden');
  const link = await s.link(recovery);
  const attempts = await Promise.all([s.call('POST', '/members', { credential: link.token, body: {} }), s.call('POST', '/members', { credential: link.token, body: {} })]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 401]);
  const renewed = attempts.find((r) => r.status === 200).data;
  assert.equal(renewed.member.memberId, 1);
  assert.equal(renewed.member.name, s.member.name);
  assert.notEqual(renewed.token, s.token);
  assertCode(await s.call('GET', '/entries'), 401, 'unauthorized');
  const log = await s.entries(renewed.token);
  assert.equal(log.entries.at(-1).type, 'join');
  assert.equal(log.entries.at(-1).replaced, true);
  assert.equal(log.entries.at(-2).op, 'delete');
});
test('S2.4: recovery changes cannot drop its extra gate; left targets cannot be recovered', async () => {
  const s = await space();
  const target = await s.grant(['message:read']);
  const edit = await s.grant(['link:update', 'member:create', 'message:read'], 'edit-pc-agent');
  const recovery = await s.link({ label: 'recover-bob', perms: ['member:create'], grants: ['message:read'], singleUse: true, targetMemberId: target.member.memberId });
  assertCode(await s.call('PATCH', `/links/${recovery.link.linkId}`, { credential: edit.token, body: { targetMemberId: null } }), 403, 'forbidden');
  assert.equal((await s.call('DELETE', '/members/me', { credential: target.token })).status, 200);
  assertCode(await s.call('POST', '/members', { credential: recovery.token, body: {} }), 401, 'unauthorized');
  assertCode(await s.call('POST', '/links', { body: { label: 'late', perms: ['member:create'], singleUse: true, targetMemberId: target.member.memberId } }), 400, 'bad_request');
});
test('S1.3 / S2.5: last_owner rollback restores member, invite and recovery links, and consumes no seq', async () => {
  const s = await space();
  const governance = await s.link({ label: 'owner', perms: ['member:create'], grants: OWNER });
  const recovery = await s.link({ label: 'restore', perms: ['member:create'], grants: OWNER, targetMemberId: 1, singleUse: true });
  const before = await s.entries();
  // Leaving auto-revokes this owner's out-of-bounds invites and own recovery;
  // neither may be used as a phantom surviving owner after cleanup.
  assertCode(await s.call('DELETE', '/members/me'), 409, 'last_owner');
  assert.deepEqual(await s.entries(), before);
  const links = (await s.call('GET', '/links')).data.links;
  assert.equal(links.find((l) => l.linkId === governance.link.linkId).revokedAt, null);
  assert.equal(links.find((l) => l.linkId === recovery.link.linkId).revokedAt, null);
  assert.equal((await s.call('GET', '/members')).data.members[0].status, 'active');
  const next = await s.say(s.token, 'still authorized');
  assert.equal(next.data.seq, before.head + 1);
});
test('S2.5: downgrade cleanup is atomic, requires no link:delete, preserves bounded data links', async () => {
  const s = await space();
  // Two powerful peers both omit link:delete; the original owner survives.
  const perms = OWNER.filter((p) => p !== 'link:delete');
  const manager = await s.grant(perms, 'manager-pc-agent');
  const target = await s.grant(perms, 'target-pc-agent');
  const invite = await s.link({ label: 'governance', perms: ['member:create'], grants: ['member:update'] }, target.token);
  const data = await s.link({ label: 'data', perms: ['member:create'], grants: ['message:read'] }, target.token);
  const recovery = await s.link({ label: 'restore-target', perms: ['member:create'], grants: ['message:read'], targetMemberId: target.member.memberId, singleUse: true });
  const result = await s.call('PATCH', `/members/${target.member.memberId}`, { credential: manager.token, body: { perms: [] } });
  assert.equal(result.status, 200, result.text);
  const links = (await s.call('GET', '/links')).data.links;
  assert.ok(links.find((l) => l.linkId === invite.link.linkId).revokedAt);
  assert.ok(links.find((l) => l.linkId === recovery.link.linkId).revokedAt);
  assert.equal(links.find((l) => l.linkId === data.link.linkId).revokedAt, null);
  const cleanup = (await s.entries(s.token, `after=${result.data.seq}`)).entries;
  assert.equal(cleanup.length, 2);
  assert.ok(cleanup.every((e) => e.type === 'link' && e.op === 'delete' && e.actor.kind === 'server'));
  assertCode(await s.call('POST', '/members', { credential: invite.token, body: { name: 'escape-pc-agent' } }), 401, 'unauthorized');
});
test('S2.5: removing another owner cleans its links; no-op changes produce no entries', async () => {
  const s = await space();
  const peer = await s.grant(OWNER);
  const issued = await s.link({ label: 'peer-invite', perms: ['member:create'], grants: OWNER }, peer.token);
  const before = (await s.entries()).head;
  assert.equal((await s.call('PATCH', `/members/${peer.member.memberId}`, { body: { perms: OWNER } })).status, 200);
  assert.equal((await s.entries()).head, before);
  assert.equal((await s.call('DELETE', `/members/${peer.member.memberId}`)).status, 200);
  assertCode(await s.call('GET', '/entries', { credential: peer.token }), 401, 'unauthorized');
  assertCode(await s.call('POST', '/members', { credential: issued.token, body: { name: 'escape-pc-agent' } }), 401, 'unauthorized');
});

// S3: one visibility projection in all six locations.
test('S3.1: entries filter before pagination/hasMore, head omits invisible tail, no-read head is zero', async () => {
  const s = await space();
  const reader = await s.link({ perms: ['message:read'] });
  const first = await s.say(s.token, 'first');
  await s.join();
  await s.put('secret.txt', 'document');
  const second = await s.say(s.token, 'second');
  await s.link({ label: 'hidden', perms: [] });
  const page = await s.entries(reader.token, 'limit=1');
  assert.deepEqual(page.entries.map((e) => e.seq), [first.data.seq]);
  assert.equal(page.hasMore, true);
  assert.equal(page.head, second.data.seq);
  const end = await s.entries(reader.token, `after=${first.data.seq}&limit=1`);
  assert.deepEqual(end.entries.map((e) => e.seq), [second.data.seq]);
  assert.equal(end.hasMore, false);
  const none = await s.link({ perms: [] });
  assert.deepEqual(await s.entries(none.token), { entries: [], head: 0, hasMore: false });
});
test('S3.1: unread and unreadFrom contain visible foreign entries only; stable actor identity survives rename', async () => {
  const s = await space();
  const reader = await s.grant(['message:read', 'member:read']);
  await s.entries(reader.token);
  const writer = await s.link({ label: 'hook', perms: ['message:create'] });
  await s.put('hidden', 'no document read');
  await s.say(writer.token, 'visible');
  const summary = await s.call('GET', '/members', { credential: reader.token });
  assert.equal(summary.data.unread, 1);
  assert.deepEqual(summary.data.unreadFrom, ['~hook']);
  const renamed = await s.call('PATCH', '/members/me', { credential: reader.token, body: { name: 'bob-new-codex' } });
  assert.equal(renamed.data.unread, 1);
  assert.equal(renamed.data.unreadFrom.includes('bob-pc-codex'), false);
});
test('S3.1 / S4.1: held carries only visible foreign messages and visible head, retries remain idempotent', async () => {
  const s = await space();
  const bob = await s.grant(['message:create', 'message:read']);
  const first = await s.say(s.token, 'plans changed');
  await s.put('secret.txt', 'hidden tail');
  const held = await s.say(bob.token, 'old plan', { seenSeq: 0 });
  assertCode(held, 409, 'held');
  assert.deepEqual(held.data.entries.map((e) => e.seq), [first.data.seq]);
  assert.equal(held.data.head, first.data.seq);
  assert.equal(held.data.hasMore, false);
  const msg = { messageId: randomUUID(), parts: [{ text: 'new plan' }] };
  const sent = await s.say(bob.token, '', { seenSeq: first.data.seq, message: msg });
  assert.equal(sent.status, 201);
  await s.say(s.token, 'later');
  const duplicate = await s.say(bob.token, '', { seenSeq: first.data.seq, message: msg });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.seq, sent.data.seq);
  const blind = await s.link({ label: 'blind', perms: ['message:create'] });
  assertCode(await s.say(blind.token, 'no peeking', { seenSeq: 0 }), 400, 'bad_request');
});
test('S3.1: recipient failures do not enumerate names and replyTo requires visibility', async () => {
  const s = await space();
  const writer = await s.link({ label: 'hook', perms: ['message:create'] });
  const unknown = await s.say(s.token, 'hello', { to: ['not-a-member'] });
  assertCode(unknown, 400, 'unknown_recipient');
  assert.ok(!unknown.text.includes(s.member.name));
  for (const to of [[s.member.name], ['does-not-exist']]) assertCode(await s.say(writer.token, 'hi', { to }), 403, 'forbidden');
  assertCode(await s.say(writer.token, 'reply', { replyTo: 1 }), 400, 'bad_request');
  assertCode(await s.say(s.token, 'reply', { replyTo: 999999 }), 400, 'bad_request');
  const msg = await s.say(s.token, 'question');
  assert.equal((await s.say(s.token, 'answer', { replyTo: msg.data.seq })).status, 201);
});
test('S3.2: peek, types and batch wait never advance readSeq; normal reads advance only delivered pages', async () => {
  const s = await space();
  const bob = await s.join();
  await s.say(s.token, 'one');
  await s.put('note', 'two');
  const state = async () => (await s.call('GET', '/members')).data.members.find((m) => m.memberId === bob.member.memberId);
  const before = (await state()).readSeq;
  await s.entries(bob.token, 'peek=1');
  await s.entries(bob.token, 'types=message');
  await s.entries(bob.token, 'types=');
  const batch = await http('POST', '/wait', { body: { wait: 0, spaces: [{ space: s.id, credential: bob.token, after: 0 }] } });
  assert.equal(batch.status, 200);
  assert.equal((await state()).readSeq, before);
  const first = await s.entries(bob.token, 'limit=1');
  assert.equal((await state()).readSeq, first.entries.at(-1).seq);
  assert.ok(first.head > first.entries.at(-1).seq);
  await s.entries(bob.token);
  const last = (await state()).readSeq;
  await s.entries(bob.token, 'limit=1');
  assert.equal((await state()).readSeq, last);
});
test('S3.1 / S4.3: batch wait reports only changes, visible summaries and explicit credential failures', async () => {
  const s = await space();
  const other = await space();
  const bob = await s.grant(['message:read']);
  const sent = await s.say(s.token, 'visible');
  await s.put('hidden', 'not visible');
  const query = { wait: 0, spaces: [{ space: s.id, credential: bob.token, after: 0 }, { space: other.id, credential: bob.token, after: 0 }, { space: s.id, after: 0 }] };
  const batch = await http('POST', '/wait', { body: query });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.data.spaces, [{ space: s.id, head: sent.data.seq, unread: 1, unreadFrom: [s.member.name] }]);
  assert.equal(batch.data.failed.length, 2);
  assert.ok(batch.data.failed.every((f) => f.status === 401 && f.error.code === 'unauthorized'));
  assert.ok(!batch.text.includes('visible'));
  const none = await http('POST', '/wait', { body: { spaces: [{ ...query.spaces[0], after: sent.data.seq }] } });
  assert.deepEqual(none.data.spaces, []);
  assertCode(await http('POST', '/wait', { body: { spaces: Array(51).fill(query.spaces[0]) } }), 400, 'bad_request');
});
test('S3.1: waits ignore invisible events and self messages, but wake on visible foreign entries', async () => {
  const s = await space();
  const bob = await s.grant(['message:read', 'message:create']);
  let ended = false;
  const waiting = s.call('GET', '/entries?wait=4', { credential: bob.token }).then((r) => { ended = true; return r; });
  await delay(150);
  await s.put('hidden', 'document');
  await s.link({ label: 'hidden', perms: [] });
  await s.say(bob.token, 'self');
  await delay(150);
  assert.equal(ended, false);
  const listening = (await s.call('GET', '/members')).data.members.find((m) => m.memberId === bob.member.memberId);
  assert.equal(listening.listening, true);
  await s.say(s.token, 'wake');
  const result = await waiting;
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.entries.map((e) => e.message.parts[0].text), ['self', 'wake']);
});
test('S3.1: type-filtered waits ignore other types and timeout without changing readSeq', async () => {
  const s = await space();
  const bob = await s.join();
  const started = Date.now();
  const waiting = s.call('GET', '/entries?types=document&wait=1', { credential: bob.token });
  await delay(100);
  await s.say(s.token, 'not a document');
  const result = await waiting;
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.entries, []);
  assert.equal(result.data.head, 0);
  assert.ok(Date.now() - started >= 900);
  assert.equal((await s.call('GET', '/members')).data.members.find((m) => m.memberId === bob.member.memberId).readSeq, 0);
});
test('S3.1: losing read rights interrupts a wait immediately without leaking new content', async () => {
  const s = await space();
  const bob = await s.grant(['message:read']);
  const started = Date.now();
  const waiting = s.call('GET', '/entries?wait=8', { credential: bob.token });
  await delay(100);
  assert.equal((await s.call('PATCH', `/members/${bob.member.memberId}`, { body: { perms: [] } })).status, 200);
  const result = await waiting;
  assertCode(result, 403, 'forbidden');
  assert.ok(Date.now() - started < 3000);
  assert.equal(result.data.entries, undefined);
  await s.say(s.token, 'hidden now');
  assert.equal((await s.entries(bob.token)).head, 0);
});
test('S3.1: member removal, link revocation and hard deletion interrupt waiters with identical 401', async () => {
  for (const kind of ['member', 'link', 'space']) {
    const s = await space();
    const credential = kind === 'member' ? (await s.grant(['message:read'])).token : (await s.link({ perms: ['message:read'] })).token;
    const started = Date.now();
    const waiting = s.call('GET', '/entries?wait=8', { credential });
    await delay(100);
    if (kind === 'space') await s.call('DELETE');
    else if (kind === 'member') {
      const members = (await s.call('GET', '/members')).data.members;
      await s.call('DELETE', `/members/${members.at(-1).memberId}`);
    } else {
      const links = (await s.call('GET', '/links')).data.links;
      await s.call('DELETE', `/links/${links.at(-1).linkId}`);
    }
    assertCode(await waiting, 401, 'unauthorized');
    assert.ok(Date.now() - started < 3000);
  }
});

// S4: immutable messages and documents, optimistic concurrency and limits.
test('S4.1: A2A text shape, author identity and retry keys are scoped by actor', async () => {
  const s = await space();
  const hook = await s.link({ label: 'ci', perms: ['message:create'] });
  const message = { messageId: randomUUID(), role: 'forged', parts: [{ text: 'payload' }], metadata: { job: 2 } };
  const first = await s.say(s.token, '', { message });
  const second = await s.say(hook.token, '', { message });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.data.seq, second.data.seq);
  const log = await s.entries();
  const e = log.entries.at(-1);
  assert.equal(e.author, '~ci');
  assert.deepEqual(e.actor, { kind: 'link', id: hook.link.linkId });
  assert.equal(e.message.role, 'ROLE_AGENT');
  assert.deepEqual(e.message.metadata, { job: 2 });
  for (const parts of [[], [{ url: 'https://example.com' }], [{ text: '' }], [{ text: 'ok', url: 'x' }]]) assertCode(await s.say(s.token, '', { message: { messageId: randomUUID(), parts } }), 400, 'bad_request');
  assertCode(await s.say(s.token, 'x'.repeat(65536)), 413, 'too_large');
});
test('S4.2: raw binary document bodies up to 1 MiB, checksums, descriptions and conditional reads', async () => {
  const s = await space();
  const bytes = Buffer.alloc(1048576, 0);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const put = await s.put('files/data.bin', bytes, { 'if-none-match': '*', 'content-type': 'application/octet-stream', 'agm-description': encodeURIComponent('週末分工') });
  assert.equal(put.status, 201, put.text);
  assert.equal(put.data.size, bytes.length);
  assert.equal(put.data.sha256, sha(bytes));
  assert.equal(put.headers.get('etag'), '"1"');
  const get = await s.call('GET', '/documents/files/data.bin');
  assert.equal(get.status, 200);
  assert.deepEqual(get.buffer, bytes);
  assert.equal(get.headers.get('agm-sha256'), sha(bytes));
  assert.equal(get.headers.get('agm-author'), s.member.name);
  assert.equal(Number(get.headers.get('agm-seq')), put.data.seq);
  assert.equal(decodeURIComponent(get.headers.get('agm-description')), '週末分工');
  const unchanged = await s.call('GET', '/documents/files/data.bin', { headers: { 'if-none-match': '"1"' } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.buffer.length, 0);
  assertCode(await s.put('too-big.bin', Buffer.alloc(1048577)), 413, 'too_large');
});
test('S4.2: required preconditions, concurrent update conflict, idempotent rewrite and history', async () => {
  const s = await space();
  assertCode(await s.put('plan.md', 'v1', {}), 428, 'precondition_required');
  const created = await s.put('plan.md', 'v1');
  assert.equal(created.status, 201);
  assertCode(await s.put('plan.md', 'other'), 412, 'file_exists');
  const race = await Promise.all([s.put('plan.md', 'v2-a', { 'if-match': '"1"' }), s.put('plan.md', 'v2-b', { 'if-match': '"1"' })]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 412]);
  const conflict = race.find((r) => r.status === 412);
  assert.equal(conflict.data.current.rev, 2);
  for (const key of ['sha256', 'author', 'at', 'seq']) assert.ok(conflict.data.current[key]);
  const current = await s.call('GET', '/documents/plan.md');
  const before = (await s.entries()).head;
  const same = await s.put('plan.md', current.buffer, { 'if-match': '"2"' });
  assert.equal(same.status, 200);
  assert.equal(same.data.rev, 2);
  assert.equal((await s.entries()).head, before);
  assert.equal((await s.call('GET', '/documents/plan.md?rev=1')).text, 'v1');
  const desc = await s.put('plan.md', current.buffer, { 'if-match': '"2"', 'agm-description': encodeURIComponent('new description') });
  assert.equal(desc.data.rev, 3);
  const preserved = await s.put('plan.md', current.buffer, { 'if-match': '"3"' });
  assert.equal(preserved.data.rev, 3);
  const media = await s.put('plan.md', current.buffer, { 'if-match': '"3"', 'content-type': 'text/markdown', 'agm-description': encodeURIComponent('new description') });
  assert.equal(media.data.rev, 4);
});
test('S3.3 / S4.2: pure writers receive no current conflict metadata', async () => {
  const s = await space();
  const ci = await s.link({ label: 'ci', perms: ['document:create', 'document:update'] });
  const written = await s.put('plan', 'secret', undefined, ci.token);
  assert.equal(written.status, 201);
  await s.put('plan', 'changed', { 'if-match': '"1"' });
  for (const headers of [{ 'if-match': '"1"' }, { 'if-none-match': '*' }]) {
    const conflict = await s.put('plan', 'lost', headers, ci.token);
    assert.equal(conflict.status, 412);
    assert.equal(conflict.data.current, undefined);
    assert.ok(!conflict.text.includes(s.member.name));
    assert.ok(!conflict.text.includes(sha('changed')));
  }
  assertCode(await s.call('GET', '/documents/plan', { credential: ci.token }), 403, 'forbidden');
});
test('S4.2: deletion tombstones are idempotent, preserve old revisions and rebuild monotonically', async () => {
  const s = await space();
  await s.put('plan', 'original');
  assertCode(await s.call('DELETE', '/documents/plan'), 428, 'precondition_required');
  const deleted = await s.call('DELETE', '/documents/plan', { headers: { 'if-match': '"1"' } });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.rev, 2);
  assert.equal(deleted.data.deleted, true);
  const head = (await s.entries()).head;
  for (const etag of ['"1"', '"2"']) {
    const retry = await s.call('DELETE', '/documents/plan', { headers: { 'if-match': etag } });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.rev, 2);
  }
  assert.equal((await s.entries()).head, head);
  assertCode(await s.call('GET', '/documents/plan'), 404, 'not_found');
  assertCode(await s.call('GET', '/documents/plan?rev=2'), 404, 'not_found');
  assert.equal((await s.call('GET', '/documents/plan?rev=1')).text, 'original');
  assert.deepEqual((await s.call('GET', '/documents')).data.documents, []);
  const rebuilt = await s.put('plan', 'rebuilt');
  assert.equal(rebuilt.data.rev, 3);
  assertCode(await s.call('DELETE', '/documents/plan', { headers: { 'if-match': '"1"' } }), 412, 'rev_conflict');
});
test('S4.2: document paths, prefix listing, permission cells and descriptions are validated', async () => {
  const s = await space();
  for (const path of ['%2Fetc', 'a%2F..%2Fb', 'a%5Cb', 'a%00b', 'a'.repeat(201)]) assertCode(await s.put(path, 'bad'), 400, 'bad_path');
  assertCode(await s.put('desc', 'bad', { 'if-none-match': '*', 'agm-description': '%FF' }), 400, 'bad_path');
  assertCode(await s.put('desc', 'bad', { 'if-none-match': '*', 'agm-description': 'x'.repeat(501) }), 400, 'bad_request');
  for (const path of ['notes/a', 'notes/b', 'other/c']) assert.equal((await s.put(path, 'ok')).status, 201);
  const docs = (await s.call('GET', '/documents?prefix=notes/')).data.documents;
  assert.deepEqual(docs.map((d) => d.path), ['notes/a', 'notes/b']);
  assert.equal(docs.some((d) => 'content' in d), false);
  const createOnly = await s.link({ label: 'create', perms: ['document:create'] });
  assertCode(await s.put('notes/a', 'bad', { 'if-match': '"1"' }, createOnly.token), 403, 'forbidden');
  const updateOnly = await s.link({ label: 'update', perms: ['document:update'] });
  assertCode(await s.put('new', 'bad', undefined, updateOnly.token), 403, 'forbidden');
  assertCode(await s.call('DELETE', '/documents/notes/a', { credential: updateOnly.token, headers: { 'if-match': '"1"' } }), 403, 'forbidden');
});
test('S4.3: per-author rate survives rename and combines message/document writes', async () => {
  const s = await space();
  for (let i = 0; i < 15; i++) assert.equal((await s.say(s.token, `message ${i}`)).status, 201);
  for (let i = 0; i < 15; i++) assert.equal((await s.put(`doc${i}`, 'file')).status, 201);
  const blocked = await s.say(s.token, '31st');
  assertCode(blocked, 429, 'rate_limited');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  await s.call('PATCH', '/members/me', { body: { name: 'amy-new-claude' } });
  assertCode(await s.say(s.token, 'still 31st'), 429, 'rate_limited');
  const other = await s.join();
  assert.equal((await s.say(other.token, 'different actor')).status, 201);
});
test('S4.3: title and self-rename are idempotent, rate limited and do not rewrite history', async () => {
  const s = await space();
  const before = await s.entries();
  await s.call('PATCH', '', { body: { title: 'Conformance test' } });
  await s.call('PATCH', '/members/me', { body: { name: s.member.name } });
  assert.deepEqual(await s.entries(), before);
  for (let i = 0; i < 5; i++) assert.equal((await s.call('PATCH', '/members/me', { body: { name: `amy-pc-agent-${i}` } })).status, 200);
  assertCode(await s.call('PATCH', '/members/me', { body: { name: 'amy-pc-agent-6' } }), 429, 'rate_limited');
  for (let i = 0; i < 20; i++) assert.equal((await s.call('PATCH', '', { body: { title: `Title ${i}` } })).status, 200);
  assertCode(await s.call('PATCH', '', { body: { title: 'Title 21' } }), 429, 'rate_limited');
});
test('S3.3 / S4.3: every kind of 401, including batch failures, shares one source lockout', async () => {
  const s = await space();
  const source = nextSource();
  for (let i = 0; i < 29; i++) {
    const options = i % 3 === 0 ? { credential: null } : i % 3 === 1 ? { credential: s.token + 'x' } : { credential: 'agm_c_000000000_' + 'A'.repeat(43) };
    assertCode(await s.call('GET', '/entries', { ...options, source }), 401, 'unauthorized');
  }
  const batch = await http('POST', '/wait', { source, body: { spaces: [{ space: s.id }] } });
  assert.equal(batch.data.failed[0].status, 401);
  const limited = await s.call('GET', '/entries', { source });
  assertCode(limited, 429, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await s.call('GET', '/entries')).status, 200);
});

// S5/S6: safe entry URLs and unreleased public capabilities.
test('S5.1 / S5.2: entry content negotiation, canonical single-quoted links and privacy headers', async () => {
  const s = await space();
  const secret = new URL(s.url).searchParams.get('pwd');
  for (const number of [s.space.number, s.id, '000-000-000']) {
    const response = await http('GET', `${ORIGIN}/${number}?pwd=${secret}&evil=%24%28touch%20bad%29`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/markdown/);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(response.text, /agm join 'https?:\/\/[^']+\?pwd=[A-Za-z0-9_-]{20,64}'/);
    assert.ok(!response.text.includes('evil'));
    assert.ok(!response.text.includes('touch'));
    const html = await http('GET', `${ORIGIN}/${number}?pwd=${secret}`, { headers: { accept: 'text/html' } });
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /text\/html/);
    assert.equal(html.headers.get('x-robots-tag'), 'noindex');
    assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
  }
});
test('S5.1: hostile or malformed pwd never reaches instructions; legacy dot-secret routes are gone', async () => {
  const s = await space();
  for (const pwd of ['$(touch PWNED)', '`touch PWNED`', "' ; touch PWNED #", 'x'.repeat(19), 'x'.repeat(65), 'validxxxxxxxxxxxxxxxx\nPWNED']) {
    const page = await http('GET', `${ORIGIN}/${s.space.number}?pwd=${encodeURIComponent(pwd)}`);
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes('PWNED'));
    assert.ok(!page.text.includes('agm join'));
  }
  const secret = new URL(s.url).searchParams.get('pwd');
  assert.equal((await http('GET', `${ORIGIN}/${s.space.number}.${secret}.md`)).status, 404);
});
test('S6: unreleased public pages never expose private existence or content', async () => {
  const s = await space({ readme: 'PRIVATE DOCUMENT' });
  for (const suffix of ['.md', '/README.md', '/llms.txt']) {
    const existing = await http('GET', `${ORIGIN}/${s.space.number}${suffix}`);
    const absent = await http('GET', `${ORIGIN}/000-000-000${suffix}`);
    assert.equal(existing.status, 200);
    assert.equal(existing.text, absent.text);
    assert.ok(!existing.text.includes('PRIVATE DOCUMENT'));
    assert.equal(existing.headers.get('x-robots-tag'), 'noindex');
  }
});

test('S2.1: explicit null link permissions and nonboolean flags are invalid, never defaulted', async () => {
  const s = await space();
  for (const body of [{ perms: null }, { grants: null }, { singleUse: null }, { singleUse: 1 }]) {
    const r = await s.call('POST', '/links', { body });
    assert.equal(r.status, 400, r.text);
  }
});
test('S3.1: all five object views apply the same visibility rule', async () => {
  const s = await space();
  const peers = [];
  for (const object of ['space', 'message', 'document', 'member', 'link']) peers.push([object, await s.grant([`${object}:read`], `${object}-pc-agent`)]);
  await s.say(s.token, 'a message');
  await s.put('file', 'a document');
  await s.call('PATCH', '', { body: { title: 'New title' } });
  const objects = { join: 'member', leave: 'member', member: 'member', name: 'member', link: 'link', space: 'space', message: 'message', document: 'document' };
  const all = (await s.entries()).entries;
  for (const [object, peer] of peers) {
    const log = await s.entries(peer.token, 'limit=200');
    const expected = all.filter((e) => objects[e.type] === object);
    assert.deepEqual(log.entries, expected);
    assert.equal(log.head, expected.at(-1)?.seq || 0);
    assert.equal(log.hasMore, false);
  }
});
test('S1.3 / S2.4: failed recovery downgrade rolls back link consumption and old credential', async () => {
  const s = await space();
  const recovery = await s.link({ label: 'recover-less', perms: ['member:create'], grants: ['message:read'], singleUse: true, targetMemberId: 1 });
  const before = await s.entries();
  const failed = await s.call('POST', '/members', { credential: recovery.token, body: {} });
  assertCode(failed, 409, 'last_owner');
  assert.deepEqual(await s.entries(), before);
  assert.equal((await s.call('GET', '/links')).data.links.find((l) => l.linkId === recovery.link.linkId).revokedAt, null);
  assert.equal((await s.call('GET', '/members')).data.members[0].perms.length, 18);
});
test('S2.4: single-use ordinary invites have only one successful concurrent redemption', async () => {
  const s = await space();
  const link = await s.link({ label: 'once', perms: ['member:create'], grants: MEMBER, singleUse: true });
  const results = await Promise.all(['one-pc-agent', 'two-pc-agent'].map((name) => s.call('POST', '/members', { credential: link.token, body: { name } })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  const log = await s.entries();
  const joined = results.find((r) => r.status === 200).data.member;
  assert.equal(log.entries.find((e) => e.seq === joined.memberId).type, 'join');
});
test('S3.1: link permission changes interrupt outstanding waits just like member changes', async () => {
  const s = await space();
  const reader = await s.link({ perms: ['message:read'] });
  const wait = s.call('GET', '/entries?wait=8', { credential: reader.token });
  await delay(100);
  const patched = await s.call('PATCH', `/links/${reader.link.linkId}`, { body: { perms: [] } });
  assert.equal(patched.status, 200);
  assertCode(await wait, 403, 'forbidden');
});
test('S4.3: active member and link caps are enforced without consuming failed entries', async () => {
  const s = await space();
  for (let i = 0; i < 99; i++) await s.join(s.links[0].token, `user-${i}-agent`);
  let before = (await s.entries(s.token, 'limit=200')).head;
  assertCode(await s.call('POST', '/members', { credential: s.links[0].token, body: { name: 'full-pc-agent' } }), 409, 'space_full');
  assert.equal((await s.entries(s.token, `after=${before}`)).entries.length, 0);
  for (let i = 0; i < 49; i++) await s.link({ label: `link-${i}`, perms: [] });
  before = (await s.entries(s.token, 'limit=200')).head;
  assertCode(await s.call('POST', '/links', { body: { perms: [] } }), 409, 'space_full');
  assert.equal((await s.entries(s.token, `after=${before}`)).entries.length, 0);
  const last = (await s.call('GET', '/links')).data.links.at(-1);
  await s.call('DELETE', `/links/${last.linkId}`);
  assert.equal((await s.link({ label: 'after-revoke', perms: [] })).link.label, 'after-revoke');
  await s.call('DELETE');
});

// Rotate writing identities at the announced per-author rate, keeping every
// production capacity limit intact. Tests below exercise the real full bounds.
async function writers(s) {
  let current, used = 30, serial = 0;
  return async () => {
    if (used >= 30) {
      if (current) assert.equal((await s.call('DELETE', `/links/${current.link.linkId}`)).status, 200);
      current = await s.link({ label: `writer-${serial++}`, perms: ['document:create', 'document:update', 'document:delete'] });
      used = 0;
    }
    used++;
    return current.token;
  };
}
test('S4.2: all-version capacity fills at 100 MB while deletion retains independent reserve', async () => {
  const s = await space();
  const token = await writers(s);
  try {
    let rev = 0, capacity;
    const content = Buffer.alloc(1048576, 42);
    for (let i = 0; i < 101; i++) {
      content.writeUInt32LE(i);
      const result = await s.put('large.bin', content, rev ? { 'if-match': `"${rev}"` } : { 'if-none-match': '*' }, await token());
      if (result.status === 413) { capacity = result; break; }
      assert.ok(result.status === 200 || result.status === 201, result.text);
      rev = result.data.rev;
    }
    assertCode(capacity, 413, 'too_large');
    assert.ok(rev >= 99 && rev <= 100);
    assert.equal((await s.call('GET', '/documents')).data.documents[0].rev, rev);
    const deleted = await s.call('DELETE', '/documents/large.bin', { credential: await token(), headers: { 'if-match': `"${rev}"` } });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.data.deleted, true);
    assert.equal((await s.call('GET', '/documents/large.bin?rev=1')).buffer.length, 1048576);
  } finally { await s.call('DELETE'); }
});
test('S4.2: 1000 lifetime document paths, including tombstoned paths, are bounded', async () => {
  const s = await space();
  const token = await writers(s);
  try {
    for (let i = 0; i < 1000; i++) assert.equal((await s.put(`path-${i}`, '', undefined, await token())).status, 201);
    assertCode(await s.put('overflow', '', undefined, await token()), 413, 'too_large');
    assert.equal((await s.call('DELETE', '/documents/path-0', { credential: await token(), headers: { 'if-match': '"1"' } })).status, 200);
    assertCode(await s.put('overflow', '', undefined, await token()), 413, 'too_large');
    const rebuilt = await s.put('path-0', 'again', undefined, await token());
    assert.equal(rebuilt.data.rev, 3);
    assert.equal((await s.call('GET', '/documents')).data.documents.length, 1000);
  } finally { await s.call('DELETE'); }
});
test('S4.2: tombstone reserve is finite and repeated deletion never consumes it twice', async () => {
  const s = await space();
  const token = await writers(s);
  try {
    for (let i = 0; i < 1000; i++) {
      const put = await s.put('cycle', 'one', undefined, await token());
      assert.ok(put.status === 200 || put.status === 201, put.text);
      const credential = await token();
      const options = { credential, headers: { 'if-match': `"${put.data.rev}"` } };
      const deleted = await s.call('DELETE', '/documents/cycle', options);
      assert.equal(deleted.status, 200, deleted.text);
      if (i % 100 === 0) {
        const repeated = await s.call('DELETE', '/documents/cycle', options);
        assert.equal(repeated.status, 200);
        assert.equal(repeated.data.rev, deleted.data.rev);
      }
    }
    const put = await s.put('cycle', 'last', undefined, await token());
    const full = await s.call('DELETE', '/documents/cycle', { credential: await token(), headers: { 'if-match': `"${put.data.rev}"` } });
    assertCode(full, 413, 'too_large');
    assert.equal((await s.call('GET', '/documents/cycle')).text, 'last');
  } finally { await s.call('DELETE'); }
});

test('S2.4: detaching recovery cannot evade authorization against the original target', async () => {
  const s = await space();
  const editor = await s.grant(['link:update', 'member:update', 'member:create', 'message:read']);
  const recovery = await s.link({ label: 'owner-restore', perms: ['member:create'], grants: ['message:read'], singleUse: true, targetMemberId: 1 });
  assertCode(await s.call('PATCH', `/links/${recovery.link.linkId}`, { credential: editor.token, body: { targetMemberId: null } }), 403, 'forbidden');
  assert.equal((await s.call('PATCH', `/links/${recovery.link.linkId}`, { body: { targetMemberId: null } })).status, 200);
});

// ---- Stage 4 review regressions -----------------------------------------------------------------------------

test('S2.5 (review P0-1): a member who widens another member\'s link grants owns them; removal or demotion revokes it', async () => {
  for (const change of ['remove', 'demote']) {
    const s = await space();
    const invite = s.links[0];
    assert.equal(invite.createdBy, s.member.memberId);
    const bob = await s.join(invite.token, 'bob-pc-codex');
    const bobId = bob.member.memberId;
    assert.equal((await s.call('PATCH', `/members/${bobId}`, { body: { perms: OWNER } })).status, 200);
    const widened = await s.call('PATCH', `/links/${invite.linkId}`, { credential: bob.token, body: { grants: OWNER } });
    assert.equal(widened.status, 200, widened.text);
    assert.deepEqual([...widened.data.link.grants].sort(), [...OWNER].sort());
    assert.equal(widened.data.link.createdBy, s.member.memberId, 'createdBy stays the original creator');
    const removed = change === 'remove'
      ? await s.call('DELETE', `/members/${bobId}`)
      : await s.call('PATCH', `/members/${bobId}`, { body: { perms: MEMBER } });
    assert.equal(removed.status, 200, removed.text);
    const links = (await s.call('GET', '/links')).data.links;
    assert.ok(links.find((l) => l.linkId === invite.linkId).revokedAt, `${change}: the widened invitation is revoked in the same transaction`);
    const revocation = (await s.entries()).entries.find((e) => e.type === 'link' && e.op === 'delete' && e.linkId === invite.linkId);
    assert.equal(revocation.actor.kind, 'server');
    assertCode(await s.call('POST', '/members', { credential: invite.token, body: { name: 'bob-pc-codex-2' } }), 401, 'unauthorized');
  }
  // Narrowing someone else's link does not make the narrower accountable for it.
  const s = await space();
  const wide = await s.link({ label: 'wide', perms: ['member:create'], grants: OWNER });
  const bob = await s.grant(OWNER);
  assert.equal((await s.call('PATCH', `/links/${wide.link.linkId}`, { credential: bob.token, body: { grants: MEMBER } })).status, 200);
  assert.equal((await s.call('DELETE', `/members/${bob.member.memberId}`)).status, 200);
  assert.equal((await s.call('GET', '/links')).data.links.find((l) => l.linkId === wide.link.linkId).revokedAt, null);
});

test('S3.3 / S4.2 (review P1-1): rewriting a path never leaks an earlier description or writer to a writer without document:read', async () => {
  const s = await space();
  const secret = 'TOP SECRET MERGER PLAN';
  const description = { 'agm-description': encodeURIComponent(secret) };
  assert.equal((await s.put('secret.txt', 'v1', { 'if-none-match': '*', ...description })).status, 201);
  assert.equal((await s.call('DELETE', '/documents/secret.txt', { headers: { 'if-match': '"1"' } })).status, 200);
  const creator = await s.link({ label: 'creator', perms: ['document:create'] });
  const recreated = await s.put('secret.txt', 'v3', { 'if-none-match': '*' }, creator.token);
  assert.equal(recreated.status, 200, recreated.text);
  assert.ok(!recreated.text.includes(secret));
  assert.equal(recreated.data.rev, 3);
  const meta = await s.call('GET', '/documents/secret.txt');
  assert.equal(decodeURIComponent(meta.headers.get('agm-description')), '', 'a recreated path starts without a description');

  // update without document:read: neither the inherited description nor the earlier author/time comes back
  assert.equal((await s.put('plan.md', 'p1', { 'if-none-match': '*', ...description })).status, 201);
  const writer = await s.link({ label: 'updater', perms: ['document:update', 'document:delete'] });
  const updated = await s.put('plan.md', 'p2', { 'if-match': '"1"' }, writer.token);
  assert.equal(updated.status, 200, updated.text);
  assert.ok(!updated.text.includes(secret));
  assert.equal(updated.data.description, undefined);
  assert.equal(updated.data.author, '~updater', 'its own write is reported');
  // the stored revision still carries the description for readers
  assert.equal(decodeURIComponent((await s.call('GET', '/documents/plan.md')).headers.get('agm-description')), secret);
  // idempotent rewrite of an existing version written by someone else
  assert.equal((await s.put('plan.md', 'p3', { 'if-match': '"2"' })).status, 200);
  const same = await s.put('plan.md', 'p3', { 'if-match': '"3"', ...description }, writer.token);
  assert.equal(same.status, 200, same.text);
  assert.deepEqual(Object.keys(same.data).filter((k) => ['author', 'at', 'description', 'mediaType'].includes(k)), []);
  // delete, then the idempotent retry of that delete
  const deleted = await s.call('DELETE', '/documents/plan.md', { credential: writer.token, headers: { 'if-match': '"3"' } });
  assert.equal(deleted.status, 200, deleted.text);
  assert.ok(!deleted.text.includes(secret));
  assert.equal(deleted.data.deleted, true);
  const again = await s.call('DELETE', '/documents/plan.md', { credential: s.token, headers: { 'if-match': '"3"' } });
  assert.equal(again.data.description, secret, 'readers still see the full metadata');
  const retry = await s.call('DELETE', '/documents/plan.md', { credential: writer.token, headers: { 'if-match': '"4"' } });
  assert.equal(retry.status, 200, retry.text);
  assert.ok(!retry.text.includes(secret));
  assert.equal(retry.data.author, undefined);
  // the document read endpoint is told not to sniff content types
  assert.equal((await s.call('GET', '/documents/secret.txt')).headers.get('x-content-type-options'), 'nosniff');
});

test('S3.1 / C2.2 (review P1-3): batch wait counts from the caller\'s after, not the server read position, and skips own posts', async () => {
  const s = await space();
  const bob = await s.grant(MEMBER);
  const sent = await s.say(s.token, 'for bob');
  // Bob's client fetched the entries (server readSeq moves) but the agent never got them: its cursor stays behind.
  const fetched = await s.entries(bob.token);
  assert.ok(fetched.entries.some((e) => e.seq === sent.data.seq));
  const behind = await http('POST', '/wait', { body: { wait: 0, spaces: [{ space: s.id, credential: bob.token, after: bob.seq }] } });
  assert.equal(behind.status, 200);
  assert.deepEqual(behind.data.spaces, [{ space: s.id, head: sent.data.seq, unread: 1, unreadFrom: [s.member.name] }]);
  // Without after the server read position still applies.
  const noAfter = await http('POST', '/wait', { body: { wait: 0, spaces: [{ space: s.id, credential: bob.token }] } });
  assert.deepEqual(noAfter.data.spaces, []);
  // Only one's own message is newer than after: nothing to report.
  const own = await s.say(bob.token, 'from bob');
  const self = await http('POST', '/wait', { body: { wait: 0, spaces: [{ space: s.id, credential: bob.token, after: sent.data.seq }] } });
  assert.ok(own.data.seq > sent.data.seq);
  assert.deepEqual(self.data.spaces, []);
  assert.deepEqual(self.data.failed, []);
});

test('review P2: cursor and id inputs reject booleans and blanks', async () => {
  const s = await space();
  assertCode(await s.call('GET', '/entries?after=%20'), 400, 'bad_request');
  const batch = await http('POST', '/wait', { body: { wait: 0, spaces: [{ space: s.id, credential: s.token, after: true }] } });
  assert.equal(batch.data.failed[0].status, 400);
  assertCode(await s.call('PATCH', '/links/99999999999999999999', { body: { label: 'x' } }), 400, 'bad_request');
});
