import {
  ApiError,
  type Env,
  type Row,
  author,
  body,
  fail,
  hash,
  integer,
  json,
  MAX_ARTIFACT,
  metadata,
  pathName,
} from './common';

export function revision(
  env: Env,
  channel: string,
  path: string,
  expected: number,
  contentType: string,
  size: number,
  digest: string,
  who: string,
  now: string,
  deleted: boolean,
  key: string | null,
) {
  return env.DB.prepare(
    `INSERT INTO revisions(channel_id,path,rev,expected_rev,content_type,size_bytes,sha256,author,updated_at,deleted,object_key)
    VALUES(?,?,COALESCE((SELECT rev FROM artifacts WHERE channel_id=? AND path=?),0)+1,?,?,?,?,?,?,?,?)`,
  ).bind(
    channel,
    path,
    channel,
    path,
    expected,
    contentType,
    size,
    digest,
    who,
    now,
    deleted ? 1 : 0,
    key,
  );
}
export async function artifactError(
  env: Env,
  channel: string,
  path: string,
  error: unknown,
): Promise<never> {
  const detail = String(error);
  if (detail.includes('artifact_exists') || detail.includes('revision_conflict')) {
    const current = await env.DB.prepare('SELECT rev FROM artifacts WHERE channel_id=? AND path=?')
      .bind(channel, path)
      .first<Row>();
    fail(
      409,
      detail.includes('artifact_exists') ? 'artifact_exists' : 'revision_conflict',
      'Read the current revision, merge, then retry.',
      { current_rev: current?.rev ?? null },
    );
  }
  if (detail.includes('storage_limit'))
    fail(413, 'storage_limit', 'Channel storage limit (1 GiB) reached.');
  if (detail.includes('not_found')) fail(404, 'not_found', 'Artifact not found.');
  throw error;
}
export async function artifacts(
  req: Request,
  url: URL,
  env: Env,
  channel: string,
  encodedPath?: string,
) {
  if (encodedPath === undefined) {
    if (req.method !== 'GET') fail(405, 'method_not_allowed', 'Use GET.');
    const prefix = url.searchParams.get('prefix') ?? '';
    const rows = await env.DB.prepare(
      'SELECT * FROM artifacts WHERE channel_id=? AND deleted=0 AND substr(path,1,length(?))=? ORDER BY path',
    )
      .bind(channel, prefix, prefix)
      .all<Row>();
    return json({ artifacts: rows.results.map(metadata) });
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedPath);
  } catch {
    fail(422, 'validation_error', 'Invalid path encoding.');
  }
  const path = pathName(decoded);
  if (req.method === 'GET') {
    const rev = url.searchParams.has('rev') ? integer(url.searchParams.get('rev'), 0) : null;
    if (rev === 0) fail(422, 'validation_error', 'rev must be positive.');
    const row = await env.DB.prepare(
      `SELECT r.* FROM revisions r JOIN artifacts a ON r.channel_id=a.channel_id AND r.path=a.path
      WHERE r.channel_id=? AND r.path=? AND r.rev=${rev === null ? 'a.rev' : '?'} AND r.deleted=0`,
    )
      .bind(channel, path, ...(rev === null ? [] : [rev]))
      .first<Row>();
    if (!row) fail(404, 'not_found', 'Artifact not found.');
    const stored = await env.ARTIFACTS.get(row.object_key);
    if (!stored)
      throw new ApiError(503, 'storage_unavailable', 'Artifact content temporarily unavailable.');
    return new Response(stored.body, {
      headers: {
        'Content-Type': row.content_type,
        ETag: `"${row.rev}"`,
        'X-Content-SHA256': row.sha256,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment',
      },
    });
  }
  if (req.method !== 'PUT' && req.method !== 'DELETE')
    fail(405, 'method_not_allowed', 'Use GET, PUT or DELETE.');
  const isDelete = req.method === 'DELETE',
    match = req.headers.get('If-Match'),
    none = req.headers.get('If-None-Match');
  if (!match && (!none || isDelete))
    fail(
      428,
      'precondition_required',
      'Use If-Match with your last-read revision, or If-None-Match: * to create.',
    );
  if ((match && none) || (none && none !== '*') || (match && !/^"[1-9]\d*"$/.test(match)))
    fail(422, 'validation_error', 'Invalid precondition headers.');
  const expected = match ? integer(match.slice(1, -1), 0) : 0;
  const who = author(req.headers.get('X-Author') ?? 'anonymous');
  const data = isDelete ? new ArrayBuffer(0) : await body(req, MAX_ARTIFACT);
  const key = isDelete ? null : `${channel}/${crypto.randomUUID()}`;
  const now = new Date().toISOString(),
    digest = await hash(data);
  // Unique staging keys prevent a losing concurrent writer from replacing a
  // winning revision. D1 publishes only after R2 confirms the bytes exist.
  if (key) await env.ARTIFACTS.put(key, data);
  try {
    const result = await env.DB.batch<Row>([
      revision(
        env,
        channel,
        path,
        expected,
        req.headers.get('Content-Type') ?? 'application/octet-stream',
        data.byteLength,
        digest,
        who,
        now,
        isDelete,
        key,
      ),
      env.DB.prepare('SELECT * FROM artifacts WHERE channel_id=? AND path=?').bind(channel, path),
    ]);
    const row = result[1].results[0];
    return json(metadata(row), expected === 0 ? 201 : 200, { ETag: `"${row.rev}"` });
  } catch (error) {
    // Never delete after an ambiguous infrastructure error: the D1 commit may
    // have succeeded. Only known transaction rollbacks are safe to clean up.
    if (key && /artifact_exists|revision_conflict|storage_limit|not_found/.test(String(error)))
      await env.ARTIFACTS.delete(key);
    return artifactError(env, channel, path, error);
  }
}
