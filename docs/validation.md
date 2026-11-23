# Local validation — 2026-11-23

Validated on Linux with Node 26.8.1 for development tools and Node 18.20.8 for the built/packed CLI. This report includes the repairs following review of `3b9f102`. No cloud deployment or npm publication was performed.

| Check | Result |
|---|---|
| `npm run typecheck` | Passed for server and CLI |
| `npm run test:server` | **18 passed**, 3 files, including deterministic fixed-window and boundary recovery cases |
| `npm run test:cli` | **16 passed**, including home-nested projects and native HTTP Unicode artifact writes |
| Built CLI subprocesses | Hook and Unicode flows passed with `AGM_TEST_NODE` pointing to Node 18.20.8 |
| `npm run build` | Passed; Worker ES module and Node CLI emitted |
| `npm run format:check` | Passed |
| OpenAPI/guide after documentation changes | Targeted cases passed (2/2) |
| `npm pack --workspace @milliways-ai/agm` | Six-file package generated; no runtime dependencies |
| Updated installed tarball under Node 18.20.8 | Passed against the production Worker build: open → private invitation → join → catchup/get/ack → addressed say → put → owner catchup/get → rotate. Both projects are under their test homes; `小明%20-codex` stays one participant with matching message/artifact counts |
| Production test-clock isolation | POST `/__test/clock` returns 404 in the production bundle; only the test harness imports the clock wrapper |
| `git diff --check` | Passed |
| Protected files | No implementation changes to PRD, install.md, SKILL.md or web-ui/wrangler.toml relative to starting commit `2ab1c22` |

The original 27-test suite missed the home-directory and header-encoding defects. Before repairing the production code, the three new targeted CLI cases failed on `3b9f102`: default selection raised EISDIR, and both Unicode signatures raised native fetch ByteString errors. All now pass. The rate cases freeze the actual workerd clock at minute offsets 0 and 59999, then separately advance from 59999 to 60000 to verify recovery without wall-clock sleeps/retries.

Earlier baseline checks on `3b9f102` remain recorded separately: local Wrangler D1 migration applied all 17 commands, Wrangler deployment dry-run recognized the D1/R2/public URL bindings, and dependency audits reported zero vulnerabilities. Migrations, Wrangler configuration and dependencies are unchanged by these repairs; these baseline checks were not repeated.

The machine's shared `/tmp` hit a user quota during the first test attempt. Successful runs used a writable temporary directory outside the checkout:

```sh
mkdir -p ../test-tmp
TMPDIR="$PWD/../test-tmp" npm run test:server
AGM_TEST_NODE=/path/to/node18 TMPDIR="$PWD/../test-tmp" npm run test:cli
```

`AGM_TEST_NODE` pointed to the downloaded Node 18.20.8 executable for the hook and Unicode subprocess checks; Vitest/Miniflare themselves ran on the development Node version. The installed-tarball smoke check ran every listed CLI command in a separate Node 18 process with isolated test homes, then disposed the local Worker.

See [acceptance.md](acceptance.md) for the per-criterion matrix. Actual unfamiliar-agent learning, a real Claude Code session and the three-round collaboration experiments remain manual validation. The terminal invitation is intentionally masked; forwarding uses the private file, as recorded in [IMPLEMENTATION_NOTES.md](../IMPLEMENTATION_NOTES.md).
