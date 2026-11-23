import { promises as fs, constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface State {
  api: string;
  channel_id: string;
  title: string;
  token: string;
  scope: 'rw' | 'read';
  author: string;
  cursor: string;
  seen_revs: Record<string, number>;
}
export function aliasName(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(value) || value === '.' || value === '..')
    throw new Error(
      'Channel alias must contain 1–100 letters, digits, dots, hyphens or underscores.',
    );
  return value;
}
async function noSymlink(path: string) {
  try {
    if ((await fs.lstat(path)).isSymbolicLink())
      throw new Error('Refusing a symlink in private state.');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
export async function privateDir(path: string) {
  await noSymlink(path);
  await fs.mkdir(path, { recursive: true, mode: 0o700 });
  await fs.chmod(path, 0o700);
}
export async function privateWrite(path: string, text: string) {
  await privateDir(dirname(path));
  await noSymlink(path);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, path);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
export async function readJSON<T>(path: string): Promise<T> {
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return JSON.parse(await handle.readFile('utf8')) as T;
  } finally {
    await handle.close();
  }
}
export class Store {
  constructor(
    public root: string,
    public cwd: string,
  ) {}
  file(alias: string) {
    return join(this.root, 'channels', `${aliasName(alias)}.json`);
  }
  pendingFile(alias: string) {
    return join(this.root, 'pending', `${aliasName(alias)}.json`);
  }
  async load(alias: string): Promise<State> {
    const value = await readJSON<State>(this.file(alias));
    if (
      !value ||
      !value.api ||
      !value.channel_id ||
      !value.token ||
      !value.author ||
      !value.seen_revs ||
      typeof value.seen_revs !== 'object' ||
      Array.isArray(value.seen_revs) ||
      typeof value.cursor !== 'string' ||
      !['rw', 'read'].includes(value.scope)
    )
      throw new Error('Invalid channel state file.');
    await fs.chmod(this.file(alias), 0o600);
    return value;
  }
  async save(alias: string, state: State) {
    await privateWrite(this.file(alias), JSON.stringify(state, null, 2) + '\n');
  }
  async current(alias?: string) {
    if (alias) return aliasName(alias);
    let directory = resolve(this.cwd);
    while (true) {
      const candidate = join(directory, '.agm');
      // ~/.agm is our private state directory, not a project binding file.
      // Other malformed project bindings must still surface as errors.
      if (candidate !== resolve(this.root)) {
        try {
          const config = await readJSON<{ channel: string }>(candidate);
          return aliasName(config.channel);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    try {
      return aliasName(
        (await readJSON<{ channel: string }>(join(this.root, 'current.json'))).channel,
      );
    } catch {
      throw new Error('No channel selected. Use agm join, agm handoff, or agm link <channel>.');
    }
  }
  async select(alias: string) {
    await privateWrite(join(this.root, 'current.json'), JSON.stringify({ channel: alias }));
  }
  async lock() {
    await privateDir(this.root);
    const path = join(this.root, 'command.lock');
    let handle;
    try {
      handle = await fs.open(path, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(
          `Another agm command holds ${path}. If it has exited, remove that lock file and retry.`,
        );
      throw e;
    }
    await handle.writeFile(String(process.pid));
    await handle.close();
    return async () => {
      await fs.unlink(path);
    };
  }
}
