import { Option, Schema } from "effect";
import { fileURLToPath } from "node:url";
import { opened } from "../mail/store.ts";
import { conceal, type Link } from "./query.ts";
import { busiest, ProviderID, ProviderStats } from "./rpc.ts";

const hour = 3_600_000;
const timeout = 8_000;

const windows = [
  { label: "24h", hours: 24 },
  { label: "7d", hours: 168 },
] as const;

type Session = Link & { created: number };
type Row = { session: string; created: number; data: string };
type Data = {
  model?: { providerID?: unknown };
  tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
  cost?: unknown;
};
type Step = {
  provider: string;
  input: number;
  output: number;
  reasoning: number;
  read: number;
  write: number;
  cost: number;
};
type Tally = Omit<Step, "provider"> & { steps: number; sessions: Set<string>; subagents: Set<string> };
type Usage = ProviderStats["windows"][number]["providers"][number];

const links = "SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_created AS created FROM session_v2";

export const usage = `
  SELECT session_id AS session, time_created AS created, data
  FROM session_message
  WHERE time_created >= ?1 AND time_created <= ?2 AND type = 'assistant'`;

const valid = Schema.is(ProviderID);

const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

function parse(text: string): Step | undefined {
  let data: Data | null;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  const provider = data?.model?.providerID;
  if (!valid(provider)) return undefined;
  const tokens = data?.tokens;
  return {
    provider,
    input: amount(tokens?.input),
    output: amount(tokens?.output),
    reasoning: amount(tokens?.reasoning),
    read: amount(tokens?.cache?.read),
    write: amount(tokens?.cache?.write),
    cost: amount(data?.cost),
  };
}

function add(tallies: Map<string, Tally>, step: Step, session: string, child: boolean) {
  const tally = tallies.get(step.provider) ?? {
    steps: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    read: 0,
    write: 0,
    cost: 0,
    sessions: new Set<string>(),
    subagents: new Set<string>(),
  };
  tallies.set(step.provider, tally);
  (child ? tally.subagents : tally.sessions).add(session);
  tally.steps += 1;
  tally.input += step.input;
  tally.output += step.output;
  tally.reasoning += step.reasoning;
  tally.read += step.read;
  tally.write += step.write;
  tally.cost += step.cost;
}

const count = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, Math.round(value));

const shape = (provider_id: string, tally: Tally): Usage => ({
  provider_id,
  sessions: tally.sessions.size,
  subagents: tally.subagents.size,
  steps: tally.steps,
  input_tokens: count(tally.input),
  output_tokens: count(tally.output),
  reasoning_tokens: count(tally.reasoning),
  cache_read_tokens: count(tally.read),
  cache_write_tokens: count(tally.write),
  cost_usd: Number(tally.cost.toFixed(8)),
});

const tokens = (entry: Usage) =>
  entry.input_tokens +
  entry.output_tokens +
  entry.reasoning_tokens +
  entry.cache_read_tokens +
  entry.cache_write_tokens;

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const ranked = (tallies: Map<string, Tally>) =>
  [...tallies]
    .map(([provider, tally]) => shape(provider, tally))
    .toSorted((a, b) => tokens(b) - tokens(a) || b.steps - a.steps || order(a.provider_id, b.provider_id))
    .slice(0, busiest)
    .toSorted((a, b) => order(a.provider_id, b.provider_id));

export const providerStats = (file: string, now = Date.now()): ProviderStats =>
  opened(file, (db) => {
    const spans = windows.map(({ label, hours }) => ({
      label,
      hours,
      from: now - hours * hour,
      tallies: new Map<string, Tally>(),
    }));
    db.run("BEGIN");
    try {
      const sessions = db.query<Session, []>(links).all();
      const hidden = conceal(sessions);
      const known = new Map(sessions.map((session) => [session.id, session]));
      const rows = db.query<Row, [number, number]>(usage).iterate(Math.min(...spans.map((span) => span.from)), now);
      for (const row of rows) {
        const session = known.get(row.session);
        if (!session || hidden.has(row.session) || (session.fork !== null && row.created < session.created)) continue;
        const step = parse(row.data);
        if (!step) continue;
        for (const span of spans)
          if (row.created >= span.from) add(span.tallies, step, row.session, session.parent !== null);
      }
    } finally {
      db.run("ROLLBACK");
    }
    return {
      observed_at: new Date(now).toISOString(),
      windows: spans.map(({ label, hours, tallies }) => ({ label, hours, providers: ranked(tallies) })),
    };
  });

const Reply = Schema.Union([ProviderStats, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

export async function readProviderStats(store: string, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(timeout);
  const proc = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), store], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGKILL",
    signal: AbortSignal.any([signal, deadline]),
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode && signal.aborted) throw new Error("provider stats aborted by the caller");
  if (proc.signalCode && deadline.aborted) throw new Error(`provider stats timed out after ${timeout / 1000}s`);
  if (proc.signalCode) throw new Error(`provider stats killed by ${proc.signalCode}`);
  const reply = decode(stdout);
  if (Option.isNone(reply)) throw new Error(`provider stats failed: ${stderr.trim().slice(-1000) || "no output"}`);
  if ("error" in reply.value) throw new Error(reply.value.error);
  return reply.value;
}

if (import.meta.main) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error("usage: stats.ts <opencode.db>");
    process.stdout.write(JSON.stringify(providerStats(file)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
