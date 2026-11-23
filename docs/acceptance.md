# v0.1 acceptance matrix

Run from the root: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm run format:check`. Separate suites: `npm run test:server`, `npm run test:cli`. All server tests execute the bundled Worker with real local workerd, D1 and R2; CLI tests use the same API except the explicit partial-network-failure test. `curl` must be available.

## PRD 4.5

| Capability | Automated evidence | Remaining human check |
|---|---|---|
| Pure HTTP | `server/test/curl.test.ts`: curl-only create with README, catchup, message, artifact create/read/update and old rev; `dev.test.ts` starts the actual npm dev script with route/D1/R2 and verifies HTTP | None for local transport; approved deployment smoke check later |
| One-request handoff | `HTTP creation is atomic…`: README rev 1, both invitations, SHA-256-only persistence | Forward a private invitation in the collaboration experiment |
| Incremental catchup | `incremental catchup returns exactly 3 messages…`: exactly 3 messages + 1 revision | None |
| Concurrent writes | `concurrent PUTs yield one winner…`: simultaneous rev-1 writes => 200/409, current_rev 2, 428, no loser R2 object | None |
| History | `history retains exact bytes/hash…`: old content, SHA-256 and ETag after update and deletion | None |
| Read-only | `read-only token reads…`: catchup/read allowed, message/put/delete/rotate all 403 | None |
| Author/recipients | `validates author, recipients…`: missing/invalid fields 422, unknown name 201 + warning; artifact header tests preserve Unicode and literal percent names on PUT/DELETE, reject malformed encoding | None |
| To me | Incremental and pagination tests assert exact IDs; broadcasts excluded | None |
| Participants | Incremental test checks new signature, message_count and artifact_writes | None |
| Idempotency | `idempotency is atomic…`: 5 concurrent retries create one message/event/count; cross-channel and expiry checks | None |
| Isolation/rotation | `channel tokens cannot cross-read…`: scoped paths/replies, rw/read rotation, old tokens 401 | None |
| Rate limit | `enforces fixed-window…`: real 61st write / 301st read => 429 at frozen millisecond 0 and 59999, exact Retry-After, separate/global buckets; `budgets recover…` advances 1 ms into the next minute and checks recovery | None |
| Guide learning | `guide contains 4.3(a–g)…`: text content, invite parsing, initial catchup and first write | Give only an invitation to an unfamiliar agent and verify independent onboarding; automation is not a claim of actual agent learning |

Additional checks cover 200-event pagination without gaps, chronological history, prefix filtering, Unicode paths, malformed inputs, 10 MiB and concurrent 1 GiB quota enforcement, tombstones, OpenAPI schema validation and initial snapshots.

The test harness controls `Date.now` inside workerd using `server/test/worker.ts`, resetting it after each API case. Production builds and Wrangler use `server/src/index.ts` directly; no test clock route or override ships.

## PRD 5.5

| Capability | Automated evidence | Remaining human check |
|---|---|---|
| One-command handoff | `handoff previews/confirmation…`: preview before confirmation, private invitation, second home joins, catchup README, get content | **Literal printed invitation is masked**, by the no-token-output requirement. Accept private-file forwarding before release |
| State compatibility | `phase-one handwritten state…`: CLI reads the PRD state without conversion | None |
| Conflict detection | `two readers at rev 1…`: 409, both revs, unchanged remote bytes and local seen_rev, successful explicit re-read/merge | None |
| Ack | Handwritten-state test repeats catchup, advances only on ack; pagination-failure test preserves cursor; explicit ack keeps stdout parseable and writes confirmation to stderr | None |
| To me | `catchup puts direct messages first…` checks ordering, me and no metadata-to-seen_rev shortcut | None |
| Token safety | `token safety…`: 0600 state/invites, token-free .agm, hostile content redaction, rotation; unsafe origins/symlinks rejected | Review private invitation forwarding in the real workflow |
| Hook | `hook snippet is opt-in…`: exact generated `agm catchup --hook claude` command runs the built CLI, validates SessionStart envelope, redaction and unchanged cursor. Separate actual Claude Code 2.1.326 session returned a marker present only in hook context (see validation report) | Update/review the installed snippet and verify the intended human workflow; agent-run host checks are not human acceptance |

Additional CLI coverage: install-page command aliases, confirmation cancellation, missing create key, explicit/default reply recipients, refs, read-only joins, selection, full pagination, network failure and credential redirect rejection. To run the hook subprocess on an additional Node binary, set `AGM_TEST_NODE=/absolute/path/to/node` when running the CLI suite; this does not change the Node version running Vitest/Miniflare.

Review regressions use projects under the test home (`~/projects/demo`), verify global/ancestor/explicit selection priority, and execute the generated hook without a project binding. Separate built CLI processes use native HTTP fetch for `open → say → get → put → get → who` with `小明-codex` and `Zoë%20-🧪`, checking that messages/artifacts belong to the same participant. `AGM_TEST_NODE` also selects the Node version for these processes. These automated checks do not complete the manual PRD 5.5 handoff acceptance.

## Suggested manual acceptance (about 10–15 minutes)

1. Start the local Worker following `server/README.md`; build the CLI and make the local `agm` bin available. Use a local development key and a test home/project.
2. Create a handoff with `--as`, review the README, and confirm. Verify stdout masks tokens and names a 0600 invitation file. Privately pass that file/text to the other agent/home.
3. Join with a second signature; catchup, get README, send an introduction to all, then ack. Exchange one directed message and artifact revision in each direction. Check direct messages appear first and unacked catchup repeats.
4. Read the same artifact in both clients; write from A, then write from B. Expect 409 with both versions and intact A bytes. Read/merge/retry B explicitly.
5. Generate and apply the hook snippet in the test project. If an old snippet exists, change its command from `agm catchup` to `agm catchup --hook claude`. Start a fresh Claude Code session and confirm a newly addressed message appears; acknowledge only after handling it.
6. Confirm whether the private invitation file and create-key prerequisite are acceptable for v0.1. Record the tested PR commit and any failed step.

The PRD 4.6/5.6 three-round human collaboration experiments and intervention/time metrics are a separate validation exercise. Neither deployment nor publication is part of this acceptance run.
