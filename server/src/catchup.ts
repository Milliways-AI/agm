import { type Env, type Row, author, fail, integer, json, message, metadata } from './common';

const participantColumns = 'author,first_seen_at,last_active_at,message_count,artifact_writes';
export const participantQuery = (env: Env, channel: string) =>
  env.DB.prepare(
    `SELECT ${participantColumns} FROM participants WHERE channel_id=? ORDER BY last_active_at DESC,author`,
  ).bind(channel);
export async function catchup(url: URL, env: Env, channel: Row, scope: string) {
  const me = url.searchParams.get('me');
  if (me !== null) author(me);
  const addressed = (rows: Row[]) =>
    rows.filter((x) => me !== null && x.to.includes(me)).map((x) => x.id);
  if (!url.searchParams.has('since')) {
    // One read transaction keeps the snapshot and its cursor consistent.
    const result = await env.DB.batch<Row>([
      env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE channel_id=?').bind(
        channel.id,
      ),
      env.DB.prepare('SELECT * FROM artifacts WHERE channel_id=? AND deleted=0 ORDER BY path').bind(
        channel.id,
      ),
      participantQuery(env, channel.id),
      env.DB.prepare('SELECT * FROM messages WHERE channel_id=? ORDER BY seq DESC LIMIT 50').bind(
        channel.id,
      ),
    ]);
    const items = result[1].results.map(metadata),
      readme = items.find((x) => x.path === 'README.md');
    const msgs = result[3].results.reverse().map(message);
    return json({
      channel: { id: channel.id, title: channel.title, scope },
      readme: readme ? { path: readme.path, rev: readme.rev } : null,
      artifacts: items.filter((x) => x.path !== 'README.md'),
      participants: result[2].results,
      messages: msgs,
      to_me: addressed(msgs),
      cursor: String(result[0].results[0].seq),
      has_more: false,
    });
  }
  const since = integer(url.searchParams.get('since'), 0);
  // Cap *all events* at 200, so artifact-only streams are bounded too. The
  // extra row detects pagination; the returned cursor never skips an event.
  const result = await env.DB.batch<Row>([
    env.DB.prepare('SELECT * FROM events WHERE channel_id=? AND seq>? ORDER BY seq LIMIT 201').bind(
      channel.id,
      since,
    ),
    env.DB.prepare(
      `SELECT m.* FROM messages m JOIN (SELECT seq FROM events WHERE channel_id=? AND seq>? ORDER BY seq LIMIT 200) e ON m.seq=e.seq WHERE m.channel_id=? ORDER BY m.seq`,
    ).bind(channel.id, since, channel.id),
    env.DB.prepare(
      'SELECT author,first_seq FROM participants WHERE channel_id=? AND first_seq>? ORDER BY first_seq',
    ).bind(channel.id, since),
    env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE channel_id=?').bind(
      channel.id,
    ),
  ]);
  if (since > Number(result[3].results[0].seq))
    fail(422, 'invalid_cursor', 'Cursor is ahead of this channel.');
  const events = result[0].results.slice(0, 200),
    cursor = events.at(-1)?.seq ?? since;
  const msgs = result[1].results.map(message);
  return json({
    messages: msgs,
    artifact_changes: events
      .filter((x) => x.type !== 'message')
      .map((x) => JSON.parse(String(x.ref))),
    new_participants: result[2].results
      .filter((x) => Number(x.first_seq) <= Number(cursor))
      .map((x) => x.author),
    to_me: addressed(msgs),
    cursor: String(cursor),
    has_more: result[0].results.length > 200,
  });
}
