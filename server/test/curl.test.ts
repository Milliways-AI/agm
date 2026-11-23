import { test, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { harness } from './harness';

test('PRD 4.5 pure HTTP: curl-only create, catchup, message, artifact create/read/update', async () => {
  const h = await harness(),
    exec = promisify(execFile);
  try {
    const address = await h.mf.ready,
      api = `${address.origin}/v1`;
    const curl = async (path: string, args: string[] = [], token?: string) => {
      const result = await exec('curl', [
        '--fail-with-body',
        '--silent',
        '--show-error',
        ...args,
        ...(token ? ['-H', `Authorization: Bearer ${token}`] : []),
        api + path,
      ]);
      return result.stdout;
    };
    const ch = JSON.parse(
      await curl('/channels', [
        '-H',
        'X-Create-Key: test-create-key',
        '-H',
        'Content-Type: application/json',
        '-d',
        JSON.stringify({ title: 'curl handoff', author: 'curl-agent', readme: '# curl' }),
      ]),
    );
    expect(ch.join_text).toContain(ch.token);
    expect(JSON.parse(await curl('/catchup', [], ch.token)).readme.rev).toBe(1);
    const sent = JSON.parse(
      await curl(
        '/messages',
        [
          '-H',
          'Content-Type: application/json',
          '-d',
          JSON.stringify({ author: 'curl-agent', to: ['*'], text: 'hello' }),
        ],
        ch.token,
      ),
    );
    expect(sent.text).toBe('hello');
    expect(
      JSON.parse(
        await curl(
          '/artifacts/spec.md',
          [
            '-X',
            'PUT',
            '-H',
            'If-None-Match: *',
            '-H',
            'X-Author: curl-agent',
            '--data-binary',
            'first',
          ],
          ch.token,
        ),
      ).rev,
    ).toBe(1);
    expect(await curl('/artifacts/spec.md', [], ch.token)).toBe('first');
    expect(
      JSON.parse(
        await curl(
          '/artifacts/spec.md',
          ['-X', 'PUT', '-H', 'If-Match: "1"', '--data-binary', 'second'],
          ch.token,
        ),
      ).rev,
    ).toBe(2);
    expect(await curl('/artifacts/spec.md?rev=1', [], ch.token)).toBe('first');
  } finally {
    await h.close();
  }
});
