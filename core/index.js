// The shared client core of Agent DM v1.0, used by the agm CLI and the local MCP server.
export * as api from "./api.js";
export * as state from "./state.js";
export * as presets from "./presets.js";
export * as isolate from "./isolate.js";
export * as entries from "./entries.js";
export * as session from "./session.js";
export { withLock } from "./lock.js";
