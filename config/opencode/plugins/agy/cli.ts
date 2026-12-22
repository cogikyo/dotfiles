import { homedir } from "node:os";
import { join } from "node:path";

export const binary = "agy";
export const ownerEnv = "OPENCODE_AGY_OWNER";
export const profile = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "gemini");
// On-disk dir stays "cages" so cached gate.ts instances match fresh hook.ts before restart.
export const rewrites = join(profile, "cages");
export const bridges = join(profile, "bridge");
export const socketEnv = "OPENCODE_BRIDGE_SOCKET";
export const tokenEnv = "OPENCODE_BRIDGE_TOKEN";
export const finishEnv = "OPENCODE_AGY_FINISH";

const billing = /^(GOOGLE_|GEMINI_|GCLOUD_|CLOUDSDK_|AGY_)/;

export function environment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !billing.test(name)) env[name] = value;
  }
  return env;
}
