# v1 server implementation notes

`protocol-v1.0-spec.md` is the unchanged authoritative specification. These notes
record response shapes and implementation choices for the CLI, MCP and UI stages.

## HTTP contract

- `POST /v1/spaces` takes `{title, name, readme?, links?}`. Omitting `links` creates
  the standard invitation; `links: []` creates none. An explicit array accepts
  ordinary link definitions. Recovery links are created separately after the space.
  The response is `{space, member, token, links, head, unread, unreadFrom}`. Each
  returned link includes its metadata, `token` and `url`; `url` at the top level is
  the first link's URL when present. The owner joins at `seq = memberId = 1`.
- `POST /spaces/{id}/links` returns `{seq, link, token, url, unread, unreadFrom}`.
  Other link responses never contain tokens or URLs. A read-only link can omit its
  label; any direct write capability, including `member:create`, needs a label.
- `POST /spaces/{id}/members` takes `{name}` for an ordinary invitation and `{}`
  for recovery. It returns `{seq, member, token, head, unread, unreadFrom}` with
  `space` only if the new member has `space:read`. It ignores caller-supplied
  permissions. Only the issuing response returns the personal token.
- `GET /spaces/{id}` returns `{space, head, unread, unreadFrom}` for a member.
  Space fields include `id`, `number`, `title`, `createdAt`, `expiresAt`, `anyone`,
  `parent: null`, `verified: null`, and the caller's visible `head`.
- `GET /entries` returns `{entries, head, hasMore, unread?, unreadFrom?}`.
  The entry array is named **entries**, including in `409 held`. When `types` is
  present, `head` also describes that filtered view. Unknown type filters produce
  an empty view. Empty `types=` still suppresses `readSeq` advancement.
- `GET /members` returns `{members, me?, head, unread?, unreadFrom?}`. `me` is the
  stable numeric `memberId`; rows include status and activity hints. A link has
  no `me` or personal unread hints. Another member's unread count is limited to
  the intersection of its read permissions and the caller's read permissions.
- `POST /wait` takes `{wait: 0, spaces: [{space, credential, after}]}`. `space` may
  use digits or dashes. It returns `{spaces, failed}`; successful changed-space
  summaries have `{space, head, unread, unreadFrom}`, and failures have
  `{space, status, error: {code, message}}`. Member unread counts use server
  `readSeq`; `after` decides whether to include the space. Link summaries count
  visible foreign entries after `after`. No credentials are echoed.
- Document JSON results include `{path, rev, mediaType, description, size,
  sha256, deleted, seq, author, at}` plus member unread hints. Document GET is raw
  bytes with `ETag`, `Agm-Seq`, `Agm-Author`, `Agm-Sha256` and `Agm-Description`.
  Lists return `{documents: [...]}` and never load/return the content BLOBs.
- A missing `Agm-Description` preserves the previous description on update; an
  explicitly empty value clears it. Media type parameters are stripped before
  storing `mediaType`. New paths return 201; existing paths/recreated paths 200.
  Preconditions are checked before same-content idempotency. Recreating a deleted
  path needs `document:create` and continues its revision sequence.
- Repeating DELETE with the tombstone's revision or the revision it deleted
  returns the same tombstone. A later recreated live revision rejects that old
  condition. This makes a lost DELETE response safely retryable.

## Storage and bounds

`Space` is a new SQLite Durable Object namespace (`v2` migration). The `Room`
export/binding and `v1` migration remain solely to keep deployment history valid;
no v0.9 API route or credential reaches them. There is no legacy data migration.

Every state mutation, corresponding entry, cleanup and owner-survival check runs
inside `ctx.storage.transactionSync()`. Exceptions roll back the entire change;
waiters are notified only after commit. HTTP crypto is completed before entering
these synchronous transactions. Storage receives only SHA-256 credential hashes.

Successful access extends `expiresAt` by 90 days. Alarm cleanup rechecks the stored
expiration, and requests also reject and hard-delete an expired space. Hard deletion
uses SQLite `deleteAll()` and interrupts outstanding waits.

Document history counts raw bytes **and bounded per-version metadata** against
100 MiB. This also bounds empty-file/description-only revision churn. There are at
most 1,000 lifetime paths, including deleted paths. Tombstones have a separate
1 MiB / 1,000-version reserve, whichever is reached first; tombstone metadata is
charged there instead of to the live/history budget. A full data budget therefore
still permits deletion while reserve remains. All limits are exposed at `/v1/info`.

Both successful message writes and document revisions share the 30/minute author
bucket. Messages additionally have a 300/hour bucket. Actor keys use stable kind/id,
so renaming cannot bypass them. Idempotent operations consume neither an entry nor
a write-rate slot. Credential failures share a persistent source bucket, including
per-item failures in `/wait`; the 30th failure starts a one-hour lockout.

## Boundaries for later stages

The CLI and complete browser API migration remain Stage 2/3 work. This stage only
changes the old HTML shell's invitation text enough to remove full-URL command
reflection and the abolished dot-secret URL. The existing browser's v0.9 data API
calls must be replaced before the integrated release. No intermediate deployment
is intended.

Phase-two anonymous access, verification, subspaces and cross-space long polling
fail with `403 feature_disabled`. Public page routes show a generic joining page
that is independent of private-space existence.

## Local verification

```sh
cd server
npm ci
npx wrangler dev --port 8787 --local --var ROOMS_PER_HOUR:1000
# In another terminal, from the repository root:
node --test tests/perms.test.js tests/protocol.test.js
```

If that port is occupied, start Wrangler on another port and set
`AGM_TEST_API=http://127.0.0.1:<port>/v1` when running the same tests. The HTTP suite
uses distinct local `CF-Connecting-IP` values to isolate source-limit cases; use a
local runtime, not a production edge that replaces that header. The capacity tests
exercise the real 100 MiB, 1,000-path and 1,000-tombstone bounds and delete their
large fixtures afterward. Permission tests import only the pure permission module;
protocol tests import no server code and use only HTTP.
