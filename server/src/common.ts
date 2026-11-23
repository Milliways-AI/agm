export interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  CREATE_KEY: string;
  PUBLIC_API_URL?: string;
}
export type Row = Record<string, any>;
export const MAX_ARTIFACT = 10 * 1024 * 1024;
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Row = {},
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}
export function fail(status: number, code: string, message: string, extra: Row = {}): never {
  throw new ApiError(status, code, message, extra);
}
export function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}
export async function hash(value: string | ArrayBuffer) {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
}
export function token(scope: 'rw' | 'read') {
  return `agm_${scope === 'rw' ? 'rw' : 'ro'}_${Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('')}`;
}
export const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
export const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
export function author(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    [...value].length > 40 ||
    value === '*' ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    fail(422, 'validation_error', 'author must be 1–40 characters and cannot be *.');
  return value;
}
export function artifactAuthor(headers: Headers): string {
  const value = headers.get('X-Author');
  const encoding = headers.get('X-Author-Encoding');
  // An explicit encoding marker preserves literal percent signs in existing
  // clients' plain X-Author headers. Decode once, then validate the signature.
  if (encoding === null) return author(value ?? 'anonymous');
  if (encoding !== 'percent-encoded-utf-8' || value === null)
    fail(422, 'validation_error', 'X-Author-Encoding requires X-Author and percent-encoded-utf-8.');
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    fail(422, 'validation_error', 'X-Author must contain valid percent-encoded UTF-8.');
  }
  return author(decoded);
}
export function pathName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    bytes(value) > 1024 ||
    value.split('/').some((x) => !x || x === '.' || x === '..') ||
    /[\\\x00-\x1f\x7f]/.test(value)
  )
    fail(422, 'validation_error', 'Invalid artifact path.');
  return value;
}
export function integer(value: string | null, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max)
    fail(422, 'validation_error', 'Invalid cursor, revision or limit.');
  return Number(value);
}
export async function body(req: Request, max: number): Promise<ArrayBuffer> {
  if (Number(req.headers.get('Content-Length')) > max)
    fail(413, 'payload_too_large', 'Request exceeds the byte limit.');
  const reader = req.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) {
      await reader.cancel();
      fail(413, 'payload_too_large', 'Request exceeds the byte limit.');
    }
    chunks.push(value);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result.buffer;
}
export async function object(req: Request, max = 128 * 1024): Promise<Row> {
  const raw = await body(req, max);
  try {
    const value = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw),
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    return fail(422, 'validation_error', 'Expected a UTF-8 JSON object.');
  }
}
export function message(row: Row) {
  return {
    id: row.id,
    seq: row.seq,
    author: row.author,
    to: JSON.parse(row.recipients),
    text: row.text,
    ...(row.reply_to ? { reply_to: row.reply_to } : {}),
    refs: JSON.parse(row.refs),
    created_at: row.created_at,
  };
}
export function metadata(row: Row): Row {
  const { channel_id, object_key, expected_rev, ...rest } = row;
  return { ...rest, deleted: !!row.deleted };
}
export async function rate(env: Env, key: string, max: number) {
  const now = Date.now(),
    window = Math.floor(now / 60000);
  const result = await env.DB.batch<Row>([
    env.DB.prepare('DELETE FROM rate_limits WHERE window < ?').bind(window - 1),
    env.DB.prepare(
      'INSERT INTO rate_limits(key,window,count) VALUES(?,?,1) ON CONFLICT(key,window) DO UPDATE SET count=count+1 RETURNING count',
    ).bind(key, window),
  ]);
  if (Number(result[1].results[0].count) > max)
    throw new ApiError(
      429,
      'rate_limited',
      'Rate limit exceeded.',
      {},
      { 'Retry-After': String(Math.max(1, Math.ceil(((window + 1) * 60000 - now) / 1000))) },
    );
}
