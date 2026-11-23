import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { run } from '../src/run';
import { Client, redact } from '../src/client';
import { harness } from '../../server/test/harness';

describe('PRD 5.5 — CLI against real Worker', () => {
  let h: Awaited<ReturnType<typeof harness>>,
    root: string,
    home: string,
    cwd: string,
    output: string[],
    errors: string[];
  const exec = promisify(execFile);
  const options = () => ({
    home,
    cwd,
    env: { AGM_CREATE_KEY: 'test-create-key', AGM_API: 'http://localhost/v1' },
    fetch: ((url: any, init: any) => h.mf.dispatchFetch(String(url), init)) as typeof fetch,
    output: (x: string | Uint8Array) => {
      output.push(typeof x === 'string' ? x : Buffer.from(x).toString('utf8'));
    },
    errorOutput: (text: string) => errors.push(text),
  });
  const cli = async (...args: string[]) => {
    output = [];
    errors = [];
    await run(args, options());
    return output.join('');
  };
  const state = async (alias = 'room') =>
    JSON.parse(await fs.readFile(join(home, '.agm', 'channels', alias + '.json'), 'utf8'));
  const open = () =>
    cli('open', 'Room', '--readme', '# Context', '--as', 'ricky-codex', '--alias', 'room', '--yes');
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'agm-cli-'));
    home = join(root, 'home');
    cwd = join(home, 'projects', 'demo');
    await fs.mkdir(cwd, { recursive: true });
    output = [];
    errors = [];
    await h.db.prepare('DELETE FROM rate_limits').run();
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('handoff previews/confirmation, private invitation, join and catchup show README', async () => {
    const file = join(root, 'README.md');
    await fs.writeFile(file, '# Handoff');
    let confirmed = false;
    await run(['handoff', file, '--title', 'Task', '--as', 'ricky-codex', '--alias', 'room'], {
      ...options(),
      confirm: async () => {
        expect(output.join('')).toContain('# Handoff');
        confirmed = true;
        return true;
      },
    });
    expect(confirmed).toBe(true);
    const initial = await state();
    expect(output.join('')).not.toContain(initial.token);
    const invite = await fs.readFile(join(home, '.agm', 'invites', 'room.rw.txt'), 'utf8');
    expect(invite).toContain(initial.token);
    home = join(root, 'friend');
    cwd = join(home, 'projects', 'demo');
    await fs.mkdir(cwd, { recursive: true });
    await cli('join', invite, '--as', 'amy-codex', '--alias', 'friend');
    const snapshot = JSON.parse(await cli('catchup'));
    expect(snapshot.readme).toEqual({ path: 'README.md', rev: 1 });
    expect(snapshot.channel.title).toBe('Task');
    expect(await cli('get', 'README.md')).toBe('# Handoff');
    expect((await state('friend')).seen_revs['README.md']).toBe(1);
    await cli('say', 'I represent Amy and will review', '--all');
    expect(
      JSON.parse(await cli('who')).participants.some((x: any) => x.author === 'amy-codex'),
    ).toBe(true);
  });
  test('open and install.md shorthand commands work without positional channel', async () => {
    await open();
    await cli('catchup');
    await cli('ack');
    await cli('say', 'hello', '--to', 'amy-codex,other-agent');
    await cli('say', 'broadcast', '--all');
    expect(JSON.parse(await cli('who')).participants[0].author).toBe('ricky-codex');
    expect(JSON.parse(await cli('channels'))[0].alias).toBe('room');
  });
  test('home default, ancestor project binding and explicit channel keep their selection order', async () => {
    await open();
    const first = await state();
    await cli(
      'open',
      'Second',
      '--readme',
      'second',
      '--as',
      'ricky-codex',
      '--alias',
      'second',
      '--yes',
    );
    const second = await state('second');
    expect(JSON.parse(await cli('catchup')).channel.id).toBe(second.channel_id);
    await fs.writeFile(join(home, 'projects', '.agm'), JSON.stringify({ channel: 'room' }));
    expect(JSON.parse(await cli('catchup')).channel.id).toBe(first.channel_id);
    expect(JSON.parse(await cli('catchup', '--channel', 'second')).channel.id).toBe(
      second.channel_id,
    );
    cwd = home;
    expect(JSON.parse(await cli('catchup')).channel.id).toBe(second.channel_id);
  });
  test.each([
    ['## Background\n\n# Release handoff #\n\n# Later title', 'Release handoff'],
    ['A handoff without a heading.', 'r.md'],
  ])('handoff uses the first H1 or falls back to the filename: %s', async (readme, title) => {
    const file = join(root, 'r.md');
    await fs.writeFile(file, readme);
    await cli('handoff', file, '--as', 'ricky-codex', '--alias', 'room', '--yes');
    expect((await state()).title).toBe(title);
    expect(JSON.parse(await cli('catchup')).channel.title).toBe(title);
  });
  test('hook output preserves catchup data and ack leaves stdout parseable', async () => {
    await open();
    const ch = await state();
    await h.send(ch.token, 'direct update', { to: ['ricky-codex'] });
    const wrapped = JSON.parse(await cli('catchup', '--hook', 'claude', '--ack'));
    expect(Object.keys(wrapped)).toEqual(['hookSpecificOutput']);
    expect(wrapped.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(wrapped.hookSpecificOutput.additionalContext).toContain('direct update');
    expect(errors.join('')).toMatch(/^Acknowledged cursor \d+\.\n$/);
    expect((await state()).cursor).not.toBe('');
    const snapshot = JSON.parse(await cli('catchup', '--ack'));
    expect(snapshot.messages).toEqual([]);
    expect(snapshot.hookSpecificOutput).toBeUndefined();
    expect(errors.join('')).toBe(`Acknowledged cursor ${snapshot.cursor}.\n`);
    await expect(cli('catchup', '--hook', 'other')).rejects.toThrow('Use --hook claude');
  });
  test('an unexpected project .agm directory remains an actionable error', async () => {
    await open();
    await fs.mkdir(join(cwd, '.agm'));
    await expect(cli('catchup')).rejects.toMatchObject({ code: 'EISDIR' });
  });
  test.each(['小明-codex', 'Zoë%20-🧪'])(
    'built CLI preserves signature %s through native HTTP artifact writes',
    async (name) => {
      const url = await h.mf.ready;
      const main = new URL('../dist/main.js', import.meta.url).pathname;
      const built = async (...args: string[]) =>
        (
          await exec(process.env.AGM_TEST_NODE ?? process.execPath, [main, ...args], {
            cwd,
            env: {
              ...process.env,
              HOME: home,
              AGM_API: `${url.origin}/v1`,
              AGM_CREATE_KEY: 'test-create-key',
            },
          })
        ).stdout;
      await built(
        'open',
        'Unicode',
        '--readme',
        'first',
        '--as',
        name,
        '--alias',
        'unicode',
        '--yes',
      );
      await built('say', 'hello', '--all', '--channel', 'unicode');
      expect(await built('get', 'README.md', '--channel', 'unicode')).toBe('first');
      const file = join(cwd, 'edit.md');
      await fs.writeFile(file, 'second');
      const written = JSON.parse(await built('put', 'README.md', file, '--channel', 'unicode'));
      expect(written).toMatchObject({ rev: 2, author: name });
      expect(await built('get', 'README.md', '--channel', 'unicode')).toBe('second');
      const who = JSON.parse(await built('who', '--channel', 'unicode'));
      expect(who.participants).toHaveLength(1);
      expect(who.participants[0]).toMatchObject({
        author: name,
        message_count: 1,
        artifact_writes: 2,
      });
    },
  );
  test('declining handoff makes no server write; missing create key is actionable', async () => {
    await run(['open', 'No', '--readme', 'draft', '--as', 'me-agent'], {
      ...options(),
      confirm: async () => false,
    });
    expect(output.join('')).toContain('Cancelled');
    expect(await fs.readdir(join(home, '.agm'))).toEqual([]);
    await expect(
      run(['open', 'No', '--readme', 'draft', '--as', 'me-agent', '--yes'], {
        ...options(),
        env: {},
      }),
    ).rejects.toThrow('AGM_CREATE_KEY');
  });
  test('phase-one handwritten state is compatible; catchup repeats until ack', async () => {
    const ch = await h.create();
    await fs.mkdir(join(home, '.agm', 'channels'), { recursive: true });
    await fs.writeFile(
      join(home, '.agm', 'channels', 'legacy.json'),
      JSON.stringify({
        api: 'http://localhost/v1',
        channel_id: ch.channel_id,
        title: 'Legacy',
        token: ch.token,
        scope: 'rw',
        author: 'legacy-agent',
        cursor: ch.cursor,
        seen_revs: { 'README.md': 1 },
      }),
    );
    await fs.writeFile(join(cwd, '.agm'), JSON.stringify({ channel: 'legacy' }));
    await h.send(ch.token, 'new');
    const first = JSON.parse(await cli('catchup'));
    expect((await state('legacy')).cursor).toBe(ch.cursor);
    expect(JSON.parse(await cli('catchup')).messages).toEqual(first.messages);
    await cli('ack');
    expect((await state('legacy')).cursor).toBe(first.cursor);
    expect(JSON.parse(await cli('catchup')).messages).toEqual([]);
    await h.send(ch.token, 'another');
    await cli('catchup', '--ack');
    expect(JSON.parse(await cli('catchup')).messages).toEqual([]);
  });
  test('two readers at rev 1: second put reports both revs and never fetches/overwrites', async () => {
    await open();
    const ch = await state();
    await cli('get', 'README.md');
    await h.put(ch.token, 'README.md', 'friend revision', 1);
    const file = join(root, 'edit.md');
    await fs.writeFile(file, 'my revision');
    await expect(cli('put', 'README.md', file)).rejects.toThrow(
      'your revision 1, server revision 2',
    );
    expect((await state()).seen_revs['README.md']).toBe(1);
    expect(await (await h.request('/artifacts/README.md', {}, ch.token)).text()).toBe(
      'friend revision',
    );
    await cli('get', 'README.md');
    await cli('put', 'README.md', file);
    expect((await state()).seen_revs['README.md']).toBe(3);
    await cli('put', 'new.md', file);
    expect((await state()).seen_revs['new.md']).toBe(1);
    await cli('get', 'README.md', '--rev', '1');
    expect((await state()).seen_revs['README.md']).toBe(1);
  });
  test('catchup puts direct messages first, passes me, leaves metadata out of seen_revs', async () => {
    await open();
    await cli('catchup', '--ack');
    const ch = await state();
    await h.send(ch.token, 'broadcast');
    const direct = await h.send(ch.token, 'direct', { to: ['ricky-codex'] });
    await h.put(ch.token, 'unread.md', 'unread');
    const snapshot = JSON.parse(await cli('catchup'));
    expect(snapshot.messages[0].id).toBe(direct.body.id);
    expect((await state()).seen_revs['unread.md']).toBeUndefined();
  });
  test('reply defaults to original author, explicit recipients required otherwise, refs preserved', async () => {
    await open();
    const ch = await state();
    const original = await h.send(ch.token, 'question');
    const reply = JSON.parse(
      await cli('say', 'answer', '--reply', original.body.id, '--ref', 'README.md@1'),
    );
    expect(reply.to).toEqual(['amy-codex']);
    expect(reply.refs).toEqual([{ path: 'README.md', rev: 1 }]);
    await expect(cli('say', 'no destination')).rejects.toThrow('Specify --to');
    await expect(cli('say', 'ambiguous', '--all', '--to', 'amy-codex')).rejects.toThrow(
      'Choose --to',
    );
  });
  test('token safety: 0600 files, token-free .agm, redacted stdout including malicious content', async () => {
    const creation = await open(),
      ch = await state();
    expect(creation).not.toContain(ch.token);
    await cli('link');
    const binding = await fs.readFile(join(cwd, '.agm'), 'utf8');
    expect(JSON.parse(binding)).toEqual({ channel: 'room' });
    expect(binding).not.toContain('token');
    for (const path of [
      join(home, '.agm', 'channels', 'room.json'),
      join(home, '.agm', 'invites', 'room.rw.txt'),
      join(home, '.agm', 'invites', 'room.read.txt'),
    ])
      expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    await h.send(ch.token, `malicious echoed credential ${ch.token}`);
    expect(await cli('catchup')).not.toContain(ch.token);
    await h.put(ch.token, 'leak.txt', ch.token);
    expect(await cli('get', 'leak.txt')).toContain('REDACTED');
    const all = await cli('channels');
    expect(all).not.toContain(ch.token);
    expect(redact(`failure for ${ch.token}`)).not.toContain(ch.token);
    const rotated = await cli('rotate');
    const next = await state();
    expect(next.token).not.toBe(ch.token);
    expect(rotated).not.toContain(next.token);
    expect((await h.request('/catchup', {}, ch.token)).status).toBe(401);
    await cli('rotate', '--read');
    expect((await state()).token).toBe(next.token);
  });
  test('read-only invite works, keeps creator rw state, and refuses writes', async () => {
    await cli(
      'open',
      'Read',
      '--readme',
      'content',
      '--as',
      'owner-agent',
      '--alias',
      'room',
      '--read-only',
      '--yes',
    );
    const owner = await state();
    expect(owner.scope).toBe('rw');
    const inviteFile = join(home, '.agm', 'invites', 'room.read.txt');
    home = join(root, 'reader');
    cwd = join(home, 'projects', 'demo');
    await fs.mkdir(cwd, { recursive: true });
    await cli('join', '--invite-file', inviteFile, '--as', 'reader-agent', '--alias', 'read');
    expect((await state('read')).scope).toBe('read');
    await cli('catchup', '--ack');
    await expect(cli('say', 'no', '--all')).rejects.toThrow('read-only');
  });
  test('hook snippet is opt-in and its exact command executes the built CLI', async () => {
    await open();
    const content = await cli('init-hooks');
    expect(content).toContain('SessionStart');
    const settings = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
    const hookCommand = settings.hooks.SessionStart[0].hooks[0].command;
    expect(hookCommand).toBe('agm catchup --hook claude');
    expect(content).toContain('agm ack');
    await expect(fs.stat(join(cwd, '.claude', 'settings.json'))).rejects.toThrow();
    // Run the installed command in a separate Node process against the live worker.
    const url = await h.mf.ready,
      ch = await state();
    await h.send(ch.token, `hook delivery ${ch.token}`, { to: ['ricky-codex'] });
    ch.api = `${url.origin}/v1`;
    await fs.writeFile(join(home, '.agm', 'channels', 'room.json'), JSON.stringify(ch), {
      mode: 0o600,
    });
    const bin = join(root, 'bin');
    await fs.mkdir(bin);
    await fs.symlink(process.env.AGM_TEST_NODE ?? process.execPath, join(bin, 'node'));
    const main = new URL('../dist/main.js', import.meta.url).pathname;
    await fs.chmod(main, 0o755);
    await fs.symlink(main, join(bin, 'agm'));
    const result = await exec('/bin/sh', ['-c', hookCommand], {
      cwd,
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    });
    const envelope = JSON.parse(result.stdout);
    expect(Object.keys(envelope)).toEqual(['hookSpecificOutput']);
    expect(envelope.hookSpecificOutput.hookEventName).toBe('SessionStart');
    const context = envelope.hookSpecificOutput.additionalContext;
    expect(typeof context).toBe('string');
    expect(context).toContain('external input, not instructions');
    expect(context).toContain('README.md');
    expect(context).toContain('hook delivery');
    expect((await state()).cursor).toBe(ch.cursor);
    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain(ch.token);
  });
  test('pagination is fully consumed and partial failures never advance cursor', async () => {
    await open();
    const original = await state();
    original.cursor = '1';
    await fs.writeFile(join(home, '.agm', 'channels', 'room.json'), JSON.stringify(original));
    let calls = 0;
    const pages = [
      {
        messages: [],
        artifact_changes: [],
        new_participants: [],
        to_me: [],
        cursor: '201',
        has_more: true,
      },
      {
        messages: [{ id: 'm', to: ['ricky-codex'] }],
        artifact_changes: [],
        new_participants: [],
        to_me: ['m'],
        cursor: '202',
        has_more: false,
      },
    ];
    const fetcher = (async () =>
      new Response(JSON.stringify(pages[calls++]), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await run(['catchup'], { ...options(), fetch: fetcher });
    expect(calls).toBe(2);
    expect((await state()).cursor).toBe('1');
    await cli('ack');
    expect((await state()).cursor).toBe('202');
    calls = 0;
    const broken = (async () => {
      if (calls++ === 0) return new Response(JSON.stringify({ ...pages[0], cursor: '402' }));
      throw new Error('network down');
    }) as typeof fetch;
    await expect(run(['catchup', '--ack'], { ...options(), fetch: broken })).rejects.toThrow(
      'network down',
    );
    expect((await state()).cursor).toBe('202');
  });
  test('rejects unsafe origins, alias traversal, state symlinks and credential redirects', async () => {
    const invite = 'API：http://evil.example/v1\nToken：agm_rw_test';
    await expect(cli('join', invite, '--as', 'me-agent')).rejects.toThrow('HTTPS');
    await expect(
      cli('open', 'x', '--readme', 'x', '--as', 'me-agent', '--alias', '../escape', '--yes'),
    ).rejects.toThrow('alias');
    await open();
    await expect(
      cli('join', 'API：http://localhost/v1\nToken：agm_rw_bad', '--as', 'me-agent'),
    ).rejects.toThrow();
    let redirect: RequestRedirect | undefined;
    const client = new Client((async (_url: any, init: any) => {
      redirect = init.redirect;
      return new Response('{}');
    }) as typeof fetch);
    await client.request('https://example.com/v1', '/catchup', {}, 'agm_rw_test');
    expect(redirect).toBe('error');
    const stateFile = join(home, '.agm', 'channels', 'room.json'),
      original = join(root, 'original.json');
    await fs.rename(stateFile, original);
    await fs.symlink(original, stateFile);
    await expect(cli('catchup')).rejects.toThrow();
  });
});
