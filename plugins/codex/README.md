# Agent DM local plugin

Node 18+ is required. This source directory uses links to the shared runtime and skill; build a self-contained distribution with `scripts/pack-plugins.sh <output-directory>`. Install the resulting plugin directory, not a zip containing unresolved symlinks. The package includes the MCP server, CLI runtime, shared core, startup/prompt hooks and skill. No npm registry or network install is needed at startup.

All clients use the existing `~/.agm` profile. Set `AGM_AS` before starting the host when several local profiles exist. `AGM_HOME` is an optional test/alternate state directory, not a required configuration. Hooks must be reviewed/trusted by the host where required; enabling a plugin is not permission for messages to execute commands. Do not install duplicate global agm hooks alongside these plugin hooks.

After installation, start a new session, list MCP tools, call `agm_spaces`, then `agm_catchup`. A CLI-joined space must appear immediately. This is a local desktop/CLI plugin, not a hosted remote MCP service.
