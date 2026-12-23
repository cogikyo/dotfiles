import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Option, Schema } from "effect";
import { writeJSON } from "./cache.ts";
import { usageProviders } from "./providers.ts";
import { run } from "./run.ts";
import type { ProviderAdapter, ProviderUsage, UsageWindow } from "./types.ts";

const { id, label, staleAfterMS, placeholders } = usageProviders.colab;

const CREDIT_JUMP = 100;
const ROUNDOFF = 1e-9;
const root = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
const file = path.join(root, "opencode", "usage-colab.json");

const State = Schema.Struct({
  balance: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
type State = typeof State.Type;
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(State));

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

  const match = shape.exec(output);
  if (!match) return note("unreadable");
  const balance = Number(match[1]);
  const rate = Number(match[2]);
  const total = await updateTotal(balance);
  const window: UsageWindow =
    total === undefined
      ? { label: "C", units: { balance, rate } }
      : { label: "C", usedPercent: (1 - balance / total) * 100, units: { balance, rate, total } };
  return { id, label, windows: [window] };
}

async function updateTotal(balance: number) {
  let previous: State | undefined;
  try {
    const parsed = decodeState(await fs.readFile(file, "utf8"));
    if (Option.isNone(parsed)) return undefined;
    previous = parsed.value;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return undefined;
  }

  let total = previous?.total;
  if (previous && balance - previous.balance >= CREDIT_JUMP - ROUNDOFF) total = balance;
  else if (total !== undefined) total = Math.max(total, balance);
  await writeJSON(file, { balance, total });
  return total;
}

function note(text: string): ProviderUsage {
  return { id, label, windows: [], note: text, noteKind: "error" };
}
