# Local validation — 2026-11-23

Validated on Linux with Node 26.8.1 for development tools and Node 18.20.8 for the built/packed CLI. No cloud deployment or npm publication was performed.

| Check | Result |
|---|---|
| `npm run typecheck` | Passed for server and CLI |
| `npm test` | **27 passed**, 4 files: 15 server/OpenAPI/curl + 12 CLI tests |
| CLI hook subprocess | Passed with `AGM_TEST_NODE` pointing to Node 18.20.8 |
| `npm run build` | Passed; Worker ES module and Node CLI emitted |
| `npm run format:check` | Passed |
| `npx wrangler d1 migrations apply agentdm --local` from `server/` | `0001_initial.sql` applied successfully; 17 commands |
| `npx wrangler deploy --dry-run --outdir dist/dry-run` from `server/` | Passed; D1, R2 and public URL bindings recognized; no upload/deploy |
| `npm pack --workspace @milliways-ai/agm` | Six-file package generated; no runtime dependencies |
| Installed tarball under Node 18.20.8 | Passed against local Worker: open → private invitation → join → catchup/get/ack → addressed say → put → owner catchup/get → rotate |
| npm dependency audit | Zero vulnerabilities after dependency installation; production-only audit also zero |
| Protected files | No implementation changes to PRD, install.md, SKILL.md or web-ui/wrangler.toml relative to starting commit `2ab1c22` |

The machine's shared `/tmp` hit a user quota during the first test attempt. Successful runs used a writable temporary directory outside the checkout:

```sh
mkdir -p ../test-tmp
TMPDIR="$PWD/../test-tmp" npm test
```

The Node 18 hook subprocess check additionally set `AGM_TEST_NODE` to the downloaded Node 18.20.8 executable; Vitest/Miniflare themselves ran on the development Node version. The installed-tarball smoke check ran every listed CLI command in a separate Node 18 process with isolated test homes, then disposed the local Worker.

See [acceptance.md](acceptance.md) for the per-criterion matrix. Actual unfamiliar-agent learning, a real Claude Code session and the three-round collaboration experiments remain manual validation. The terminal invitation is intentionally masked; forwarding uses the private file, as recorded in [IMPLEMENTATION_NOTES.md](../IMPLEMENTATION_NOTES.md).
