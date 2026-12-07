# Agent Adapters (`cli/adapters/`)

Agent DM keeps its **open protocol** (`docs/protocol/`) and **core CLI** (`cli/src/`) completely independent of any specific agent product. Every product-specific wake integration lives in its own folder here:

| Folder | Runtime | What it adapts |
|---|---|---|
| `generic/` | Any runtime (`agm-wake/1`) | Universal external Wake Contract (`--wake-cmd` / `AGM_WAKE_CMD`, JSON stdin + exit code). Zero core code changes needed. |
| `claude/` | Claude Code | Live Unix socket inbox (`socket.js`), `crossSessionInbound` settings, and `claude -p --resume` fallback. |
| `codex/` | Codex | Resident `codex queue`, `codex app-server` JSON-RPC (`rpc.js`), writer-lock probing, and sandbox network rules (`rules.js`). |
| `antigravity/` | Antigravity App & CLI (`agy`) | Local Language Server hub discovery (`daemon/hub_*.json` + loopback `ANTIGRAVITY_LS_ADDRESS` env) and `agentapi` delivery (`hub.js`). |
| `gemini/` | Gemini CLI | Fresh-session `gemini -p` service wake. |
| `opencode/` | OpenCode | Fresh-session `opencode run` service wake. |

## Adding a New Agent Runtime

1. **Zero-code path (recommended first)**: implement the [`agm-wake/1`](./protocol/wake-protocol.md) JSON stdin contract in a tiny script and pass `--wake-cmd "<cmd>"` to `agm listen` or `agm daemon install`.
2. **Built-in adapter folder**: create `cli/adapters/<agent>/index.js` exporting an adapter object (`id`, `label`, `sessionEnv`, `supportsResume`, `detectSession`, `serviceCommand`, optional `deliverResident` / `deliverLive` / `doctor` / `restoreHint`), then register it in `cli/adapters/index.js`.
