import {
  type Env,
  type Row,
  author,
  bytes,
  fail,
  id,
  integer,
  json,
  message,
  object,
  pathName,
} from './common';

export async function messages(req: Request, url: URL, env: Env, channel: string) {
  if (req.method === 'GET') {
    const limit = integer(url.searchParams.get('limit'), 50, 200);
    if (limit < 1) fail(422, 'validation_error', 'limit must be 1–200.');
    const before = integer(url.searchParams.get('before'), Number.MAX_SAFE_INTEGER);
    const to = url.searchParams.get('to');
    if (to !== null && to !== '*') author(to);
    const rows = await env.DB.prepare(
      `SELECT * FROM messages WHERE channel_id=? AND seq<? ${to === null ? '' : 'AND EXISTS(SELECT 1 FROM json_each(recipients) WHERE value=?)'} ORDER BY seq DESC LIMIT ?`,
    )
      .bind(channel, before, ...(to === null ? [] : [to]), limit)
      .all<Row>();
    return json({ messages: rows.results.reverse().map(message) });
  }
  if (req.method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST.');
  const input = await object(req),
    who = author(input.author);
  if (
    !Array.isArray(input.to) ||
    input.to.length < 1 ||
    input.to.length > 20 ||
    (input.to.some((x: unknown) => x === '*') && !(input.to.length === 1 && input.to[0] === '*'))
  )
    fail(422, 'validation_error', 'to must contain 1–20 names or ["*"].');
  const to = [...new Set<string>(input.to.map((x: unknown) => (x === '*' ? '*' : author(x))))];
  if (typeof input.text !== 'string' || !input.text.length || bytes(input.text) > 16384)
    fail(422, 'validation_error', 'text must contain 1–16384 UTF-8 bytes.');
  const refs = input.refs ?? [];
  if (!Array.isArray(refs) || refs.length > 20)
    fail(422, 'validation_error', 'refs must contain at most 20 references.');
  const normalizedRefs = refs.map((ref: Row) => {
    if (!ref || !Number.isSafeInteger(ref.rev) || ref.rev < 1)
      fail(422, 'validation_error', 'refs require path and positive rev.');
    return { path: pathName(ref.path), rev: ref.rev };
  });
  if (input.reply_to !== undefined) {
    if (typeof input.reply_to !== 'string') fail(422, 'validation_error', 'Invalid reply_to.');
    const original = await env.DB.prepare('SELECT author FROM messages WHERE channel_id=? AND id=?')
      .bind(channel, input.reply_to)
      .first<Row>();
    if (!original)
      fail(422, 'validation_error', 'reply_to must identify a message in this channel.');
    if (!to.includes(original.author) && !to.includes('*'))
      fail(422, 'validation_error', 'A reply must include the original author.');
  }
  const key = input.idempotency_key ?? null;
  if (key !== null && (typeof key !== 'string' || !key || bytes(key) > 200))
    fail(422, 'validation_error', 'idempotency_key must contain 1–200 bytes.');
  const msgId = id('msg'),
    now = Date.now(),
    created = new Date(now).toISOString();
  const recipients = JSON.stringify(to),
    references = JSON.stringify(normalizedRefs);
  const size = bytes(
    JSON.stringify({
      author: who,
      to,
      text: input.text,
      reply_to: input.reply_to,
      refs: normalizedRefs,
    }),
  );
  let row: Row;
  try {
    const result = await env.DB.batch<Row>([
      env.DB.prepare(
        'UPDATE messages SET idempotency_key=NULL,key_expires=NULL WHERE channel_id=? AND key_expires<=?',
      ).bind(channel, now),
      env.DB.prepare(
        `INSERT INTO messages(id,channel_id,author,recipients,text,reply_to,refs,created_at,idempotency_key,key_expires,size_bytes)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ? IS NULL OR NOT EXISTS(SELECT 1 FROM messages WHERE channel_id=? AND idempotency_key=?)`,
      ).bind(
        msgId,
        channel,
        who,
        recipients,
        input.text,
        input.reply_to ?? null,
        references,
        created,
        key,
        key === null ? null : now + 86400000,
        size,
        key,
        channel,
        key,
      ),
      env.DB.prepare(
        'SELECT * FROM messages WHERE channel_id=? AND (id=? OR (? IS NOT NULL AND idempotency_key=?))',
      ).bind(channel, msgId, key, key),
    ]);
    row = result[2].results[0];
  } catch (error) {
    if (String(error).includes('storage_limit'))
      fail(413, 'storage_limit', 'Channel storage limit (1 GiB) reached.');
    throw error;
  }
  const participants = await env.DB.prepare('SELECT author FROM participants WHERE channel_id=?')
    .bind(channel)
    .all<Row>();
  const known = new Set(participants.results.map((x) => x.author));
  const warnings = JSON.parse(row.recipients)
    .filter((name: string) => name !== '*' && !known.has(name))
    .map((name: string) => ({ code: 'unknown_recipient', name }));
  return json({ ...message(row), ...(warnings.length ? { warnings } : {}) }, 201);
}
