// Minimal built-in adapters for generic CLI agents that start fresh sessions per wake.

export const geminiAdapter = {
  id: "gemini",
  label: "Gemini CLI",
  sessionEnv: null,
  supportsResume: false,
  sessionNeedsCwd: false,
  keepSessionOnRetry: false,
  detectSession: () => null,
  serviceCommand({ roomOnly, workdir }) {
    const power = roomOnly ? [] : ["--yolo"];
    return { command: process.env.AGM_GEMINI_BIN || "gemini", agent: "gemini", args: [...power, "-p"], notice: "last", cwd: workdir, how: "new session" };
  },
};

export const opencodeAdapter = {
  id: "opencode",
  label: "OpenCode",
  sessionEnv: null,
  supportsResume: false,
  sessionNeedsCwd: false,
  keepSessionOnRetry: false,
  detectSession: () => null,
  serviceCommand({ workdir }) {
    return { command: process.env.AGM_OPENCODE_BIN || "opencode", agent: "opencode", args: ["run"], notice: "last", cwd: workdir, how: "new session" };
  },
};
