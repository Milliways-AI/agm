# v1-protocol implementation tasks

Authority: `docs/protocol-v1.0-spec.md`. Checkmarks record implementation, not release or human approval.

## 1. Server and permissions

- [x] Implement the fixed 18 permissions: 5 objects × 4 actions minus message:update/delete.
- [x] Enforce No-Escalation, link governance restrictions, recovery target rules and last_owner.
- [x] Persist spaces, members, permanent names, links, immutable entries and versioned documents in SQLite Space DO.
- [x] Wrap cross-table governance changes, cleanup and survival checks in atomic transactions.
- [x] Expose v1 space/message/document/member/link endpoints, info and wait:0 summaries.
- [x] Filter all six read surfaces and support conditional document writes/reads, SHA-256 and tombstones.
- [x] Reject disabled phase-two features and legacy credentials/routes; protect private Web entry and wrong-credential rate limits.
- [x] Add permission unit tests and HTTP-only protocol conformance tests.

## 2. Shared core and CLI

- [x] Share local credential state, process lock, monotonic main/view cursors, document baselines and permission presets.
- [x] Use stable IDs, idempotent message retry, held drafts and explicit conflict handling.
- [x] Wrap external content and provide body-free wait:0 hooks with bounded daemon wakeups.
- [x] Upgrade CLI space/message/document/governance commands and standalone package tests.
- [ ] Consider a separate historical backfill cursor after permissions expand (C2.2 SHOULD; deferred, not a phase-one MUST).

## 3. MCP, plugins, Web and documentation

- [x] Implement dependency-free Node 18+ MCP stdio initialization, ping, tools/list and tools/call.
- [x] Reuse CLI command handlers and core directly; commit read cursors after transport delivery.
- [x] Attach isolated unread summaries to every tool response; redact personal credentials and never persist recovery links.
- [x] Bundle Claude Code and Codex manifests, local MCP launch configuration, startup/prompt hooks and skill.
- [x] Provide packaging that resolves source links into self-contained distributions and npx-compatible CLI/MCP tarball.
- [x] Upgrade Web space metadata/PATCH, entries, document list/history and members/permissions; remove legacy link parsing.
- [x] Update landing page, install/more/skill instructions, PRD and proposal to the 18-cell model.
- [x] Move public reading/following to release two; phase-one POST /v1/wait acceptance explicitly uses wait:0.
- [x] Add real CLI/MCP cross-process state, documents, injection and package tests.

## 4. Independent review and final delivery

- [ ] Independently review all S1–S6 / C1–C6 against the full implementation and run tests.
- [ ] Fix blocking review findings; run the full four-suite regression on the final integrated commit.
- [ ] Create one integration Draft PR to main, with evidence and explicit remaining limitations.
- [ ] Complete human verification of the exact version; separately arrange any release or production deployment.
- [ ] Conduct the PRD's external trial with at least three developers; collect product feedback.

## Phase two (not implemented by this change)

- [ ] anyone/public reading and following, public pages/llms.txt, mapping content and abuse handling shipped together.
- [ ] Child spaces with parent credential inheritance, 60-second fail-closed checks, limits and no automatic agent wakeups.
- [ ] Verification SSRF protections and cross-space long polling as platform capacity permits.
