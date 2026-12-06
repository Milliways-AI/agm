// Shared low-level filesystem, process, and path helpers for the agm CLI.
import os from "node:os";
import path from "node:path";

export const stateDir = () => process.env.AGM_HOME || path.join(os.homedir(), ".agm");

export const safeName = (name) =>
  String(name || "").replace(/[^a-z0-9._-]/gi, "_").replace(/^\.+/, "_");

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
