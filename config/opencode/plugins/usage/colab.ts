import path from "node:path";
import { usageProviders } from "./providers.ts";
import { run } from "./run.ts";
import type { ProviderAdapter, ProviderUsage, UsageWindow } from "./types.ts";

const { id, label, staleAfterMS, placeholders } = usageProviders.colab;

const grant = 1000;

const job = path.resolve(import.meta.dirname, "..", "..", "skills", "domains", "colab", "job.sh");
const shape =
  /^Current balance: (\d+(?:\.\d+)?) compute units\nUsage rate: (\d+(?:\.\d+)?)\/hr\nActive assignments: \d+\n?$/;
const signIn = /To authorize colab-cli/;

export const colabUsage: ProviderAdapter = {
  id,
  label,
  placeholders: [...placeholders],
  poll: {
    minFetchIntervalMS: 5 * 60_000,
    errorBackoffMS: 5 * 60_000,
    warnBackoffMS: 0,
    rateLimitBackoffMS: 60 * 60_000,
    staleAfterMS,
  },
  load,
};

async function load(): Promise<ProviderUsage> {
  const { output, errors, code, timedOut } = await run([job, "colab", "usage"]);
  if (signIn.test(errors)) return { id, label, windows: [], note: "sign-in", noteKind: "warn" };
  if (timedOut) return note("timeout");
  if (code === 127) return note("no job.sh");
  if (code !== 0) return note(`exit ${code}`);
  const window = reading(output);
  return window ? { id, label, windows: [window] } : note("unreadable");
}

export function reading(output: string): UsageWindow | undefined {
  const match = shape.exec(output);
  if (!match) return undefined;
  const balance = Number(match[1]);
  const rate = Number(match[2]);
  const used = Math.max(0, Math.min(100, (1 - balance / grant) * 100));
  return { label: "C", usedPercent: used, units: { balance, rate } };
}

function note(text: string): ProviderUsage {
  return { id, label, windows: [], note: text, noteKind: "error" };
}
