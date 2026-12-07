// OpenCode wake adapter: launches a fresh `opencode run` session per wake.

export const opencodeAdapter = {
  id: "opencode",
  label: "OpenCode",
  sessionEnv: null,
  supportsResume: false,
  sessionNeedsCwd: false,
  keepSessionOnRetry: false,
  detectSession: () => null,
  serviceCommand({ workdir }) {
    return {
      command: process.env.AGM_OPENCODE_BIN || "opencode",
      agent: "opencode",
      args: ["run"],
      notice: "last",
      cwd: workdir,
      how: "new session",
    };
  },
};
