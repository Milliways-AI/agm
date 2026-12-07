// Antigravity App & CLI (`agy`) wake adapter: local Language Server + `agentapi send-message`.
import fs from "node:fs";
import path from "node:path";
import { verifyDelivery } from "../../src/delivery.js";
import { stateDir as dir, safeName as safe } from "../../src/util.js";
import { antigravityAgentApi, antigravityHub, antigravitySend } from "./hub.js";
export * from "./hub.js";

function readSavedAuthEnv(name) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir(), `service-${safe(name)}.env.json`), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export const antigravityAdapter = {
  id: "antigravity",
  label: "Antigravity",
  sessionEnv: "ANTIGRAVITY_CONVERSATION_ID",
  supportsResume: true,
  sessionNeedsCwd: false,
  keepSessionOnRetry: true,
  directOnly: true,

  detectSession(env = process.env) {
    return env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null;
  },

  onBind(name, serviceApi) {
    serviceApi?.refreshAuthEnv?.(name);
  },

  serviceCommand({ own, workdir }) {
    return {
      agent: "antigravity",
      direct: true,
      session: own?.session || null,
      cwd: own?.cwd || workdir,
      how: own ? `antigravity ${own.session}` : "antigravity",
    };
  },

  async deliverResident({ name, targetId, text }) {
    const env = process.env.ANTIGRAVITY_LS_ADDRESS ? undefined : readSavedAuthEnv(name);
    const res = await antigravitySend(targetId, text, env ? { env } : undefined);
    return { delivered: !!res.ok, errText: res.error || "" };
  },

  async deliverLive({ name, own, text, targets, loadAuthEnv, report, log }) {
    if (!own?.session) {
      log("No Antigravity conversation recorded for this agent; cannot deliver wake.");
      return { code: 1, deliveryHow: "antigravity", verified: false, unconfirmed: [] };
    }
    const res = await antigravitySend(own.session, text, { env: loadAuthEnv(name) });
    if (!res.ok) {
      log(`Could not wake Antigravity conversation ${own.session}: ${res.error || "unknown error"}.`);
      return { code: 1, deliveryHow: `antigravity ${own.session}`, verified: false, unconfirmed: [] };
    }
    const deliveryHow = `antigravity ${own.session}`;
    log(`Delivered wake to Antigravity conversation ${own.session}; verifying readSeq.`);
    const check = await verifyDelivery(name, targets);
    if (check.verified) {
      await report(60, "agent");
    } else {
      log(`Warning: Antigravity wake was not confirmed read (${check.unconfirmed.map((u) => u.title).join(", ")}).`);
    }
    return { code: 0, deliveryHow, verified: check.verified, unconfirmed: check.unconfirmed };
  },

  restoreHint(name) {
    return `Restore it from that Antigravity session: agm listen --as ${name} (run it once).`;
  },

  async doctor({ names, loadAuthEnv, ok, warn }) {
    let hub = await antigravityHub();
    let apiExe = antigravityAgentApi();
    if (!hub) {
      for (const name of names) {
        const auth = loadAuthEnv(name);
        if (!auth.ANTIGRAVITY_LS_ADDRESS) continue;
        const mergedEnv = { ...process.env, ...auth };
        const found = await antigravityHub({ env: mergedEnv });
        if (found) {
          hub = found;
          apiExe = apiExe || antigravityAgentApi(mergedEnv);
          break;
        }
      }
    }
    if (hub && apiExe) {
      const label = hub.source === "env" ? "Antigravity CLI hub" : "Antigravity App hub";
      ok(`${label} reachable (${hub.address}, agentapi ready)`);
    } else {
      warn("Antigravity hub or agentapi not found -> open Antigravity App or run inside Antigravity CLI to enable direct conversation wakes");
    }
  },
};
