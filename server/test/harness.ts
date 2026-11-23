import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function harness() {
  const entry = fileURLToPath(new URL('./worker.ts', import.meta.url));
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: built.outputFiles[0].text,
      compatibilityDate: '2026-11-01',
      d1Databases: ['DB'],
      r2Buckets: ['ARTIFACTS'],
      bindings: { CREATE_KEY: 'test-create-key', PUBLIC_API_URL: 'http://localhost/v1' },
      port: 0,
    }),
  );
  const db = await mf.getD1Database('DB');
  const sql = await readFile(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8');
  // D1 exec separates by newline. Use prepared full statements for triggers.
  let pending = '';
  for (const line of sql.replace(/^--.*$/gm, '').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    pending += text + '\n';
    if (/^CREATE TRIGGER/i.test(pending.trim()) ? text !== 'END;' : !text.endsWith(';')) continue;
    await db.prepare(pending).run();
    pending = '';
  }
  const request = (path: string, options: RequestInit = {}, token?: string) =>
    mf.dispatchFetch(`http://localhost/v1${path}`, {
      ...options,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
    });
  const json = async (path: string, options: RequestInit = {}, token?: string) => {
    const response = await request(path, options, token);
    return {
      status: response.status,
      body: (await response.json()) as any,
      headers: response.headers,
    };
  };
  const create = async (readme: string | undefined = '# Start') => {
    const result = await json('/channels', {
      method: 'POST',
      headers: { 'X-Create-Key': 'test-create-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Test room',
        author: 'ricky-codex',
        ...(readme === undefined ? {} : { readme }),
      }),
    });
    if (result.status !== 201) throw new Error(`Create failed: ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const send = (token: string, text: string, extra: any = {}) =>
    json(
      '/messages',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: 'amy-codex', to: ['*'], text, ...extra }),
      },
      token,
    );
  const put = (token: string, path: string, content: string, rev?: number) =>
    json(
      `/artifacts/${path}`,
      {
        method: 'PUT',
        headers: {
          'X-Author': 'amy-codex',
          ...(rev ? { 'If-Match': `"${rev}"` } : { 'If-None-Match': '*' }),
        },
        body: content,
      },
      token,
    );
  const setTime = async (time: number | null) => {
    const response = await mf.dispatchFetch('http://localhost/__test/clock', {
      method: 'POST',
      body: JSON.stringify(time),
    });
    if (response.status !== 204) throw new Error('Unable to set the test Worker clock.');
  };
  return { mf, db, request, json, create, send, put, setTime, close: () => mf.dispose() };
}
