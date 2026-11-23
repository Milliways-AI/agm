# Local validation — 2026-11-23

Validated on Linux with Node 26.8.1 for development tools and Node 18.20.8 for the built/packed CLI. This report includes the repairs following review of `3b9f102` and the local debugging report on `8640d2c`. No cloud deployment or npm publication was performed.

| Check | Result |
|---|---|
| `npm run typecheck` | Passed for server and CLI |
| `npm test` | **39 passed**, 5 files: **20 server + 19 CLI** |
| Actual Wrangler dev smoke | Isolated copy of the current dev script/config, including production route: local D1 migration, HTTP guide, channel creation, catchup and R2 readback passed; child process group stopped afterward |
| Server regressions | Deterministic fixed windows/boundary recovery, Unicode headers and remote HTTPS enforcement all passed |
| CLI regressions | Home-nested projects, native HTTP Unicode writes, hook envelope/redaction/no automatic ack, parseable catchup with explicit ack, and handoff title defaults passed |
| Built CLI subprocesses | Hook and Unicode flows passed with `AGM_TEST_NODE` pointing to Node 18.20.8 |
| `npm run build` | Passed; Worker ES module and Node CLI emitted |
| `npm run format:check` | Passed |
| OpenAPI/guide | Passed within the complete suite |
| `npm pack --workspace @milliways-ai/agm` | Six-file package generated; no runtime dependencies |
| Updated installed tarball under Node 18.20.8 | Passed against the production Worker build: open → private invitation → join → catchup/get/ack → addressed say → put → owner catchup/get → rotate. Both projects are under their test homes; `小明%20-codex` stays one participant with matching message/artifact counts |
| Production test-clock isolation | POST `/__test/clock` returns 404 in the production bundle; only the test harness imports the clock wrapper |
| Actual Claude Code 2.1.326 session | Fresh `claude -p` session received the installed CLI's generated SessionStart output and returned the random marker present only in a directed channel message. Debug log confirmed `additionalContext` with no unrecognized hook keys; cursor stayed unchanged |
| `git diff --check` | Passed |
| Protected files | No implementation changes to PRD, install.md, SKILL.md or web-ui/wrangler.toml relative to starting commit `2ab1c22` |

The original 27-test suite missed the home-directory and header-encoding defects. Before repairing the production code, the three new targeted CLI cases failed on `3b9f102`: default selection raised EISDIR, and both Unicode signatures raised native fetch ByteString errors. All now pass. The rate cases freeze the actual workerd clock at minute offsets 0 and 59999, then separately advance from 59999 to 60000 to verify recovery without wall-clock sleeps/retries.

The 34-test suite on `8640d2c` did not launch Wrangler through the README's npm script, and its hook test only checked command execution. The new dev smoke retains the production route, and the hook test now consumes the generated command and validates the Claude envelope. Local debugging also confirmed the prior bare catchup JSON was ignored by an actual Claude session. Existing installations must regenerate their snippet or change the hook command to `agm catchup --hook claude`.

Earlier baseline checks on `3b9f102` remain recorded separately: Wrangler deployment dry-run recognized the D1/R2/public URL bindings, and dependency audits reported zero vulnerabilities. Deployment configuration and dependencies are unchanged; these baseline checks were not repeated. The local migration is now rerun by the dev smoke test.

The machine's shared `/tmp` hit a user quota during the first test attempt. Successful runs used a writable temporary directory outside the checkout:

```sh
mkdir -p ../test-tmp
AGM_TEST_NODE=/path/to/node18 TMPDIR="$PWD/../test-tmp" npm test
```

`AGM_TEST_NODE` pointed to the downloaded Node 18.20.8 executable for the hook and Unicode subprocess checks; Vitest/Miniflare themselves ran on the development Node version. The installed-tarball smoke check ran every listed CLI command in a separate Node 18 process with isolated test homes, then disposed the local Worker.

The actual-host check used only synthetic channel data, disabled model tools/MCP and user/project settings, and supplied the generated hook explicitly. A local `agm` launcher scoped the hook's home to the test channel; no existing host settings were edited. Its random marker was absent from the prompt, so returning it verifies context delivery rather than merely a successful exit. This agent-run session is technical evidence, not 林謙's human acceptance.

See [acceptance.md](acceptance.md) for the per-criterion matrix. Human verification in the intended workflow, unfamiliar-agent learning and the three-round collaboration experiments remain pending. The terminal invitation is intentionally masked; forwarding uses the private file, as recorded in [IMPLEMENTATION_NOTES.md](../IMPLEMENTATION_NOTES.md).
