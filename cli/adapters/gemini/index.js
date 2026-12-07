// Gemini CLI wake adapter: launches a fresh `gemini -p` session per wake.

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
    return {
      command: process.env.AGM_GEMINI_BIN || "gemini",
      agent: "gemini",
      args: [...power, "-p"],
      notice: "last",
      cwd: workdir,
      how: "new session",
    };
  },
};
