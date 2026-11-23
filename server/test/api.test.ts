import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { harness } from './harness';

describe('PRD 4.5 — real Worker / D1 / R2', () => {
  let h: Awaited<ReturnType<typeof harness>>, ch: any;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    await h.db.prepare('DELETE FROM rate_limits').run();
    ch = await h.create();
  });
  afterEach(async () => {
    await h.setTime(null);
  });

  test('remote origins still require HTTPS while local development allows HTTP', async () => {
    const insecure = await h.mf.dispatchFetch('http://agentdm.milliways.ai/v1/guide');
    expect(insecure.status).toBe(400);
    expect(await insecure.json()).toMatchObject({ error: { code: 'https_required' } });
    expect((await h.mf.dispatchFetch('https://agentdm.milliways.ai/v1/guide')).status).toBe(200);
    expect((await h.request('/guide')).status).toBe(200);
  });

  test('HTTP creation is atomic, includes README and invitations, stores only token hashes', async () => {
    expect(ch.token).toMatch(/^agm_rw_[a-f0-9]{64}$/);
    expect(ch.read_token).toMatch(/^agm_ro_[a-f0-9]{64}$/);
    expect(ch.join_text).toContain(ch.token);
    expect(ch.join_text_read_only).toContain(ch.read_token);
    const stored = await h.db
      .prepare('SELECT * FROM channels WHERE id=?')
      .bind(ch.channel_id)
      .first();
    expect(stored?.rw_hash).toBe(createHash('sha256').update(ch.token).digest('hex'));
    expect(JSON.stringify(stored)).not.toContain(ch.token);
    const snap = await h.json('/catchup', {}, ch.token);
    expect(snap.body).toMatchObject({
      channel: { id: ch.channel_id, title: 'Test room', scope: 'rw' },
      readme: { path: 'README.md', rev: 1 },
      has_more: false,
    });
    const read = await h.request('/artifacts/README.md', {}, ch.token);
    expect(await read.text()).toBe('# Start');
    expect(read.headers.get('ETag')).toBe('"1"');
    expect((await h.json('/channels', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await h.json(`/catchup?token=${ch.token}`)).status).toBe(401);
  });
  test('incremental catchup returns exactly 3 messages, one revision, new participant and exact to_me', async () => {
    const baseline = (await h.json('/catchup', {}, ch.token)).body.cursor;
    await h.send(ch.token, 'broadcast');
    const direct = await h.send(ch.token, 'direct', { to: ['ricky-codex'] });
    await h.send(ch.token, 'other', { to: ['someone-else'] });
    await h.put(ch.token, 'README.md', 'updated', 1);
    const page = (await h.json(`/catchup?since=${baseline}&me=ricky-codex`, {}, ch.token)).body;
    expect(page.messages).toHaveLength(3);
    expect(page.artifact_changes).toHaveLength(1);
    expect(page.artifact_changes[0]).toMatchObject({
      path: 'README.md',
      rev: 2,
      op: 'put',
      author: 'amy-codex',
    });
    expect(page.to_me).toEqual([direct.body.id]);
    expect(page.new_participants).toEqual(['amy-codex']);
    expect(page.has_more).toBe(false);
    expect((await h.json(`/catchup?since=${page.cursor}`, {}, ch.token)).body.messages).toEqual([]);
    const participants = (await h.json('/participants', {}, ch.token)).body.participants;
    expect(participants.find((x: any) => x.author === 'amy-codex')).toMatchObject({
      message_count: 3,
      artifact_writes: 1,
    });
  });
  test('concurrent PUTs yield one winner, current rev on 409, and no precondition gives 428', async () => {
    const responses = await Promise.all([
      h.put(ch.token, 'README.md', 'A', 1),
      h.put(ch.token, 'README.md', 'B', 1),
    ]);
    expect(responses.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(responses.find((x) => x.status === 409)?.body.error).toMatchObject({
      code: 'revision_conflict',
      current_rev: 2,
    });
    expect(
      (await h.json('/artifacts/README.md', { method: 'PUT', body: 'x' }, ch.token)).status,
    ).toBe(428);
    expect((await h.put(ch.token, 'README.md', 'new')).body.error.code).toBe('artifact_exists');
    const count = await h.db
      .prepare('SELECT COUNT(*) AS n FROM revisions WHERE channel_id=? AND path=?')
      .bind(ch.channel_id, 'README.md')
      .first();
    expect(count?.n).toBe(2);
    const bucket = await h.mf.getR2Bucket('ARTIFACTS');
    expect((await bucket.list({ prefix: ch.channel_id + '/' })).objects).toHaveLength(2);
  });
  test('history retains exact bytes/hash after update and delete; deletion emits an event', async () => {
    await h.put(ch.token, 'README.md', 'second', 1);
    const baseline = (await h.json('/catchup', {}, ch.token)).body.cursor;
    expect((await h.json('/artifacts/README.md', { method: 'DELETE' }, ch.token)).status).toBe(428);
    expect(
      (
        await h.json(
          '/artifacts/README.md',
          { method: 'DELETE', headers: { 'If-Match': '"1"' } },
          ch.token,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await h.json(
          '/artifacts/README.md',
          { method: 'DELETE', headers: { 'If-Match': '"2"', 'X-Author': 'amy-codex' } },
          ch.token,
        )
      ).body,
    ).toMatchObject({ rev: 3, deleted: true });
    expect((await h.request('/artifacts/README.md', {}, ch.token)).status).toBe(404);
    const old = await h.request('/artifacts/README.md?rev=1', {}, ch.token);
    expect(await old.text()).toBe('# Start');
    expect(old.headers.get('X-Content-SHA256')).toBe(
      createHash('sha256').update('# Start').digest('hex'),
    );
    expect(
      (await h.json(`/catchup?since=${baseline}`, {}, ch.token)).body.artifact_changes[0],
    ).toMatchObject({ op: 'delete', rev: 3 });
    expect((await h.json('/artifacts', {}, ch.token)).body.artifacts).toEqual([]);
    expect((await h.put(ch.token, 'README.md', 'restore', 3)).body.rev).toBe(4);
  });
  test('read-only token reads but cannot call any authenticated write endpoint', async () => {
    expect((await h.json('/catchup', {}, ch.read_token)).body.channel.scope).toBe('read');
    expect((await h.request('/artifacts/README.md', {}, ch.read_token)).status).toBe(200);
    for (const [method, path] of [
      ['POST', '/messages'],
      ['PUT', '/artifacts/a'],
      ['DELETE', '/artifacts/README.md'],
      ['POST', '/token/rotate'],
    ]) {
      const result = await h.json(
        path,
        { method, body: method === 'DELETE' ? undefined : '{}' },
        ch.read_token,
      );
      expect(result.status).toBe(403);
      expect(result.body.error.code).toBe('read_only');
    }
  });
  test('validates author, recipients, UTF-8 sizes, refs and replies; unknown recipient warns', async () => {
    for (const extra of [
      { author: undefined },
      { to: undefined },
      { author: '*' },
      { author: 'a'.repeat(41) },
      { to: [] },
      { to: ['*', 'amy'] },
      { to: Array(21).fill('a') },
      { text: '中'.repeat(5462) },
      { refs: Array(21).fill({ path: 'a', rev: 1 }) },
      { refs: [{ path: '../a', rev: 1 }] },
      { reply_to: 'missing' },
    ]) {
      expect((await h.send(ch.token, 'test', extra)).status).toBe(422);
    }
    const response = await h.send(ch.token, 'hi', { to: ['unknown'] });
    expect(response.status).toBe(201);
    expect(response.body.warnings).toEqual([{ code: 'unknown_recipient', name: 'unknown' }]);
    expect(
      (await h.send(ch.token, 'reply', { reply_to: response.body.id, to: ['ricky-codex'] })).status,
    ).toBe(422);
    expect(
      (await h.send(ch.token, 'reply', { reply_to: response.body.id, to: ['amy-codex'] })).status,
    ).toBe(201);
    expect((await h.json('/messages', { method: 'POST', body: '{broken' }, ch.token)).status).toBe(
      422,
    );
  });
  test('idempotency is atomic under concurrency, expires after 24h, and is scoped to channel', async () => {
    const duplicate = await Promise.all(
      Array.from({ length: 5 }, () => h.send(ch.token, 'once', { idempotency_key: 'retry' })),
    );
    expect(new Set(duplicate.map((x) => x.body.id)).size).toBe(1);
    expect((await h.json('/messages', {}, ch.token)).body.messages).toHaveLength(1);
    expect(
      (await h.json('/participants', {}, ch.token)).body.participants.find(
        (x: any) => x.author === 'amy-codex',
      ).message_count,
    ).toBe(1);
    const other = await h.create();
    expect((await h.send(other.token, 'other', { idempotency_key: 'retry' })).body.id).not.toBe(
      duplicate[0].body.id,
    );
    await h.db
      .prepare('UPDATE messages SET key_expires=? WHERE id=?')
      .bind(Date.now() - 1, duplicate[0].body.id)
      .run();
    expect((await h.send(ch.token, 'again', { idempotency_key: 'retry' })).body.id).not.toBe(
      duplicate[0].body.id,
    );
  });
  test('channel tokens cannot cross-read artifacts or messages; rotations revoke immediately', async () => {
    const other = await h.create();
    await h.put(other.token, 'private.txt', 'B only');
    const msg = await h.send(other.token, 'B message');
    expect((await h.request('/artifacts/private.txt', {}, ch.token)).status).toBe(404);
    expect((await h.send(ch.token, 'cross reply', { reply_to: msg.body.id })).status).toBe(422);
    for (const scope of ['read', 'rw']) {
      const old = scope === 'read' ? ch.read_token : ch.token;
      const rotated = await h.json(
        '/token/rotate',
        { method: 'POST', body: JSON.stringify({ scope }) },
        ch.token,
      );
      expect(rotated.status).toBe(200);
      expect((await h.json('/catchup', {}, old)).status).toBe(401);
      expect((await h.json('/catchup', {}, rotated.body.token)).status).toBe(200);
      expect((await h.json('/catchup', {}, other.token)).status).toBe(200);
    }
  });
  test.each([0, 59999])(
    'enforces fixed-window read/write/global limits at millisecond %i',
    async (offset) => {
      const now = Date.UTC(2026, 10, 23, 4, 34) + offset;
      await h.setTime(now);
      await h.db.prepare('DELETE FROM rate_limits').run();
      for (let i = 0; i < 60; i++) expect((await h.send(ch.token, String(i))).status).toBe(201);
      const exceeded = await h.send(ch.token, '61');
      expect(exceeded.status).toBe(429);
      expect(Number(exceeded.headers.get('Retry-After'))).toBe(offset === 0 ? 60 : 1);
      expect((await h.json('/catchup', {}, ch.token)).status).toBe(200);
      await h.db.prepare('DELETE FROM rate_limits').run();
      for (let i = 0; i < 300; i++)
        expect((await h.json('/participants', {}, ch.read_token)).status).toBe(200);
      expect((await h.json('/participants', {}, ch.read_token)).status).toBe(429);
      expect((await h.json('/participants', {}, ch.token)).status).toBe(200);
      await h.db
        .prepare('INSERT OR REPLACE INTO rate_limits(key,window,count) VALUES(?,?,?)')
        .bind('global:read', Math.floor(now / 60000), 3000)
        .run();
      expect((await h.request('/guide')).status).toBe(429);
    },
  );
  test('read/write/global rate budgets recover exactly at the next minute boundary', async () => {
    const minute = Date.UTC(2026, 10, 23, 4, 34);
    await h.setTime(minute + 59999);
    await h.db.prepare('DELETE FROM rate_limits').run();
    for (let i = 0; i < 60; i++) expect((await h.send(ch.token, String(i))).status).toBe(201);
    for (let i = 0; i < 300; i++)
      expect((await h.json('/participants', {}, ch.read_token)).status).toBe(200);
    for (const response of [
      await h.send(ch.token, 'over'),
      await h.json('/participants', {}, ch.read_token),
    ]) {
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('1');
    }
    await h.db
      .prepare('INSERT OR REPLACE INTO rate_limits(key,window,count) VALUES(?,?,?)')
      .bind('global:read', minute / 60000, 3000)
      .run();
    expect((await h.request('/guide')).status).toBe(429);
    await h.setTime(minute + 60000);
    expect((await h.send(ch.token, 'new minute')).status).toBe(201);
    expect((await h.json('/participants', {}, ch.read_token)).status).toBe(200);
    expect((await h.request('/guide')).status).toBe(200);
  });
  test('artifact signatures decode UTF-8 once, preserve legacy percent names and validate before writing', async () => {
    const path = '/artifacts/names.md';
    expect(
      (
        await h.json(
          path,
          {
            method: 'PUT',
            headers: { 'If-None-Match': '*', 'X-Author': 'literal%20-name' },
            body: 'first',
          },
          ch.token,
        )
      ).body.author,
    ).toBe('literal%20-name');
    const name = '小明%20-codex';
    const headers = {
      'If-Match': '"1"',
      'X-Author': encodeURIComponent(name),
      'X-Author-Encoding': 'percent-encoded-utf-8',
    };
    expect(
      (await h.json(path, { method: 'PUT', headers, body: 'second' }, ch.token)).body.author,
    ).toBe(name);
    expect(
      (
        await h.json(
          path,
          { method: 'DELETE', headers: { ...headers, 'If-Match': '"2"' } },
          ch.token,
        )
      ).body.author,
    ).toBe(name);
    for (const value of ['%E4%ZZ', '%C0%AF', '%0A', encodeURIComponent('中'.repeat(41))]) {
      const result = await h.json(
        '/artifacts/invalid.md',
        {
          method: 'PUT',
          headers: {
            'If-None-Match': '*',
            'X-Author': value,
            'X-Author-Encoding': 'percent-encoded-utf-8',
          },
          body: 'invalid',
        },
        ch.token,
      );
      expect(result.status).toBe(422);
    }
    for (const headers of [
      { 'If-None-Match': '*', 'X-Author': 'name', 'X-Author-Encoding': 'unknown' },
      { 'If-None-Match': '*', 'X-Author-Encoding': 'percent-encoded-utf-8' },
    ]) {
      expect(
        (
          await h.json(
            '/artifacts/invalid.md',
            { method: 'PUT', headers, body: 'invalid' },
            ch.token,
          )
        ).status,
      ).toBe(422);
    }
    expect((await h.request('/artifacts/invalid.md', {}, ch.token)).status).toBe(404);
  });
  test('paginates 200 events without gaps, recent 50/history in chronological order, exact recipient filter', async () => {
    const baseline = ch.cursor;
    for (let i = 0; i < 205; i++) {
      if (i % 50 === 0) await h.db.prepare('DELETE FROM rate_limits').run();
      await h.send(ch.token, String(i), { to: [i % 2 ? 'ricky-codex' : '*'] });
    }
    const first = (await h.json(`/catchup?since=${baseline}&me=ricky-codex`, {}, ch.token)).body;
    expect(first.messages).toHaveLength(200);
    expect(first.has_more).toBe(true);
    expect(first.to_me).toHaveLength(100);
    const second = (await h.json(`/catchup?since=${first.cursor}`, {}, ch.token)).body;
    expect(second.messages).toHaveLength(5);
    expect(second.has_more).toBe(false);
    expect(new Set([...first.messages, ...second.messages].map((x) => x.id)).size).toBe(205);
    const initial = (await h.json('/catchup', {}, ch.token)).body;
    expect(initial.messages).toHaveLength(50);
    expect(initial.messages[0].text).toBe('155');
    const filtered = (await h.json('/messages?to=ricky-codex&limit=10', {}, ch.token)).body
      .messages;
    expect(filtered).toHaveLength(10);
    expect(filtered.every((x: any) => x.to[0] === 'ricky-codex')).toBe(true);
    const older = (await h.json(`/messages?before=${filtered[0].seq}&limit=2`, {}, ch.token)).body
      .messages;
    expect(older[1].seq).toBeLessThan(filtered[0].seq);
    expect(older[0].seq).toBeLessThan(older[1].seq);
  });
  test('enforces 10 MiB artifact / 1 GiB historical channel budget without partial events', async () => {
    expect(
      (
        await h.json(
          '/artifacts/large',
          {
            method: 'PUT',
            headers: { 'If-None-Match': '*' },
            body: 'x'.repeat(10 * 1024 * 1024 + 1),
          },
          ch.token,
        )
      ).status,
    ).toBe(413);
    await h.db
      .prepare('UPDATE channels SET storage_bytes=? WHERE id=?')
      .bind(1073741822, ch.channel_id)
      .run();
    const baseline = (await h.json('/catchup', {}, ch.token)).body.cursor;
    const race = await Promise.all([h.put(ch.token, 'a', 'aa'), h.put(ch.token, 'b', 'bb')]);
    expect(race.map((x) => x.status).sort()).toEqual([201, 413]);
    expect((await h.send(ch.token, 'over budget')).body.error.code).toBe('storage_limit');
    const delta = (await h.json(`/catchup?since=${baseline}`, {}, ch.token)).body;
    expect(delta.artifact_changes).toHaveLength(1);
    expect(delta.messages).toHaveLength(0);
    expect(
      (
        await h.json(
          '/artifacts/README.md',
          { method: 'DELETE', headers: { 'If-Match': '"1"' } },
          ch.token,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.db
          .prepare('SELECT storage_bytes FROM channels WHERE id=?')
          .bind(ch.channel_id)
          .first()
      )?.storage_bytes,
    ).toBe(1073741824);
  });
  test('guide contains 4.3(a–g), HTTP onboarding and external-input warning; invite-only first write works', async () => {
    const guide = await h.request('/guide');
    expect(guide.headers.get('Content-Type')).toContain('text/plain');
    const text = await guide.text();
    for (const marker of [
      '(a)',
      '(b)',
      '(c)',
      '(d)',
      '(e)',
      '(f)',
      '(g)',
      'seen_revs',
      'If-Match',
      '外部输入',
    ])
      expect(text).toContain(marker);
    const api = ch.join_text.match(/API：([^\n]+)/)[1],
      credential = ch.join_text.match(/Token：(agm_rw_[a-f0-9]+)/)[1];
    expect(api).toBe('http://localhost/v1');
    expect((await h.json('/catchup?me=guest-agent', {}, credential)).status).toBe(200);
    expect(
      (await h.send(credential, 'I represent Guest and will review', { author: 'guest-agent' }))
        .status,
    ).toBe(201);
  });
  test('prefix listing, invalid headers/cursors and Unicode paths', async () => {
    await h.put(ch.token, encodeURIComponent('規格') + '/a.md', 'content');
    await h.put(ch.token, 'other.md', 'other');
    expect(
      (await h.json('/artifacts?prefix=' + encodeURIComponent('規格/'), {}, ch.token)).body
        .artifacts,
    ).toHaveLength(1);
    expect(
      await (
        await h.request('/artifacts/' + encodeURIComponent('規格') + '/a.md', {}, ch.token)
      ).text(),
    ).toBe('content');
    for (const query of ['since=bogus', 'since=9999999999999999', 'me=*'])
      expect((await h.json('/catchup?' + query, {}, ch.token)).status).toBe(422);
    expect(
      (
        await h.json(
          '/artifacts/a',
          { method: 'PUT', headers: { 'If-Match': '1' }, body: 'x' },
          ch.token,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await h.json(
          '/artifacts/%2e%2e%2Fa',
          { method: 'PUT', headers: { 'If-None-Match': '*' }, body: 'x' },
          ch.token,
        )
      ).status,
    ).toBe(422);
  });
});
