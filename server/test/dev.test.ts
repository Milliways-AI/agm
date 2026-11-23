import { test, expect } from 'vitest';
import { mkdtemp, cp, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

test('README npm run dev serves local HTTP with production routes, D1 and R2', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agm-wrangler-'));
  const server = fileURLToPath(new URL('../', import.meta.url));
  const modules = fileURLToPath(new URL('../../node_modules/', import.meta.url));
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  };
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown> | undefined;
  try {
    // Copy the actual README configuration and dev script, preserving its route.
    // Private dev vars and persisted data belong only to this test fixture.
    for (const path of ['src', 'migrations', 'wrangler.toml', 'package.json'])
      await cp(join(server, path), join(root, path), { recursive: true });
    await symlink(modules, join(root, 'node_modules'), 'dir');
    await writeFile(
      join(root, '.dev.vars'),
      'CREATE_KEY="dev-smoke-key"\nPUBLIC_API_URL="http://localhost:8787/v1"\n',
      { mode: 0o600 },
    );
    await promisify(execFile)(
      process.execPath,
      [
        join(modules, 'wrangler/bin/wrangler.js'),
        'd1',
        'migrations',
        'apply',
        'agentdm',
        '--local',
      ],
      { cwd: root, env, timeout: 20000 },
    );
    child = spawn('npm', ['run', 'dev', '--', '--port', '0', '--inspector-port', '0'], {
      cwd: root,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    closed = new Promise((resolve) => child!.once('close', resolve));
    const origin = await new Promise<string>((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(new Error(`Wrangler startup timeout: ${log}`)), 20000);
      const read = (chunk: Buffer) => {
        log = (log + chunk.toString()).slice(-16000);
        const ready = log.match(/Ready on (http:\/\/[^\s\x1b]+)/);
        if (ready) {
          clearTimeout(timer);
          resolve(ready[1]);
        }
      };
      child!.stdout!.on('data', read);
      child!.stderr!.on('data', read);
      child!.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child!.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Wrangler exited ${code}: ${log}`));
      });
    });
    const guide = await fetch(`${origin}/v1/guide`);
    expect(guide.status).toBe(200);
    expect(await guide.text()).toContain('HTTP 快速开始');
    const created = await fetch(`${origin}/v1/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Create-Key': 'dev-smoke-key' },
      body: JSON.stringify({ title: 'Dev smoke', author: 'dev-agent', readme: '# Local R2' }),
    });
    expect(created.status).toBe(201);
    const channel = (await created.json()) as { token: string };
    const headers = { Authorization: `Bearer ${channel.token}` };
    const catchup = await fetch(`${origin}/v1/catchup`, { headers });
    expect(catchup.status).toBe(200);
    expect(await catchup.json()).toMatchObject({ readme: { path: 'README.md', rev: 1 } });
    const artifact = await fetch(`${origin}/v1/artifacts/README.md`, { headers });
    expect(artifact.status).toBe(200);
    expect(await artifact.text()).toBe('# Local R2');
  } finally {
    if (child?.pid) {
      // Kill only this test's process group (npm, Wrangler, workerd), then reap it.
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
