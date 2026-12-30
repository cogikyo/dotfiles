import { Option, Schema, type Types } from "effect";
import { fileURLToPath } from "node:url";
import { pricing } from "./pricing.ts";
import { busiest, ProviderStats, type Tokens } from "./rpc.ts";
import { current, started, stepsFile, type Row, type Session } from "./steps.ts";
import { tag } from "./tags.ts";

const hour = 3_600_000;
const timeout = 8_000;

const windows = [
  { label: "24h", hours: 24 },
  { label: "7d", hours: 168 },
] as const;

type Hour = Types.Mutable<ProviderStats["hourly"][number]>;
type Totals = ProviderStats["windows"][number]["totals"];
export type Step = Row & Pick<Hour, "estimate_usd" | "unpriced_tokens">;
type Tally = Hour & { steps: number; sessions: Set<string>; subagents: Set<string>; cost_usd: number };

export function inventory(sessions: Session[]) {
  const roots = { open: 0, closed: 0 };
  const known = new Map<string, Session>();
  for (const session of sessions) {
    if (session.hidden) continue;
    known.set(session.id, session);
    if (session.parent !== null || session.archived !== null) continue;
    const state = tag(session.title ?? undefined)?.state;
    if (state === "archived" || state === "research") continue;
    if (state === "closed" || session.closed) roots.closed++;
    else roots.open++;
  }
  return { known, roots };
}

export const priced = (row: Row, estimate: ReturnType<typeof pricing>): Step => ({
  ...row,
  ...(row.source === "grok" || row.cost_usd
    ? { estimate_usd: row.cost_usd, unpriced_tokens: 0 }
    : estimate(row.provider, row.model, row)),
});

export const empty = (): Hour => ({
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  estimate_usd: 0,
  unpriced_tokens: 0,
});

const newTally = (): Tally => ({ ...empty(), steps: 0, cost_usd: 0, sessions: new Set(), subagents: new Set() });

export function add(bucket: Hour, step: Step) {
  bucket.input_tokens += step.input_tokens;
  bucket.output_tokens += step.output_tokens;
  bucket.reasoning_tokens += step.reasoning_tokens;
  bucket.cache_read_tokens += step.cache_read_tokens;
  bucket.cache_write_tokens += step.cache_write_tokens;
  bucket.estimate_usd += step.estimate_usd;
  bucket.unpriced_tokens += step.unpriced_tokens;
}

function record(tally: Tally, step: Step, session?: Session) {
  add(tally, step);
  tally.cost_usd += step.cost_usd;
  if (!session) return;
  (session.parent === null ? tally.sessions : tally.subagents).add(session.id);
  tally.steps += 1;
}

const count = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, Math.round(value));

export const bucket = (tally: Hour): Hour => ({
  input_tokens: count(tally.input_tokens),
  output_tokens: count(tally.output_tokens),
  reasoning_tokens: count(tally.reasoning_tokens),
  cache_read_tokens: count(tally.cache_read_tokens),
  cache_write_tokens: count(tally.cache_write_tokens),
  estimate_usd: Number(tally.estimate_usd.toFixed(8)),
  unpriced_tokens: count(tally.unpriced_tokens),
});

const shape = (tally: Tally): Totals => ({
  ...bucket(tally),
  sessions: tally.sessions.size,
  subagents: tally.subagents.size,
  steps: tally.steps,
  cost_usd: Number(tally.cost_usd.toFixed(8)),
});

export const tokens = (entry: Tokens) =>
  entry.input_tokens +
  entry.output_tokens +
  entry.reasoning_tokens +
  entry.cache_read_tokens +
  entry.cache_write_tokens;

export const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const ranked = (tallies: Map<string, Tally>) =>
  Array.from(tallies, ([provider_id, tally]) => ({ provider_id, ...shape(tally) }))
    .toSorted((a, b) => tokens(b) - tokens(a) || b.steps - a.steps || order(a.provider_id, b.provider_id))
    .slice(0, busiest)
    .toSorted((a, b) => order(a.provider_id, b.provider_id));

export function providerStats(file: string, steps: string, now = Date.now()): ProviderStats {
  const observed_at = new Date(now).toISOString();
  const hourly = Array.from({ length: 24 }, empty);
  const first = Math.floor(now / hour) - hourly.length + 1;
  const spans = windows.map(({ label, hours }) => ({
    label,
    hours,
    from: now - hours * hour,
    totals: newTally(),
    tallies: new Map<string, Tally>(),
  }));
  const from = Math.min(...spans.map((span) => span.from));
  const { sessions, estimate, rows } = current(file, steps, now, (source, table, list, deadline) => ({
    sessions: list,
    estimate: pricing(source, observed_at.slice(0, 10)),
    rows: started(table, { from, to: now + 1, now, deadline }),
  }));
  const { known, roots } = inventory(sessions);
  for (const row of rows) {
    let session: Session | undefined;
    if (row.source === "opencode") {
      session = known.get(row.session);
      if (!session || (session.fork !== null && row.created < session.created)) continue;
    }
    const step = priced(row, estimate);
    const slot = hourly[Math.floor(row.created / hour) - first];
    if (slot) add(slot, step);
    for (const span of spans) {
      if (row.created < span.from) continue;
      record(span.totals, step, session);
      record(span.tallies.getOrInsertComputed(step.provider, newTally), step, session);
    }
  }
  return {
    observed_at,
    roots,
    hourly: hourly.map(bucket),
    windows: spans.map(({ label, hours, totals, tallies }) => ({
      label,
      hours,
      totals: shape(totals),
      providers: ranked(tallies),
    })),
  };
}

const Reply = Schema.Union([ProviderStats, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

type Probe<T> = (input: T, signal: AbortSignal) => Promise<unknown>;

function channel<T>(probe: Probe<T>, signal: AbortSignal) {
  const end = new AbortController();
  const stop = () => end.abort();
  const pending = AbortSignal.any([signal, end.signal]);
  return {
    onDisconnect: stop,
    onExit: stop,
    ipc(input: T, child: Bun.ReadableSubprocess) {
      if (pending.aborted || child.killed) return;
      void probe(input, pending)
        .then((reply) => !pending.aborted && !child.killed && child.send(reply))
        .catch(() => {
          if (!pending.aborted && !child.killed) child.kill();
        });
    },
  };
}

export async function readStats<A extends object, T = never>(
  store: string,
  signal: AbortSignal,
  job: {
    name: string;
    url: string;
    timeout: number;
    steps?: string;
    args?: string[];
    probe?: Probe<T>;
    decode: (text: string) => Option.Option<A | { error: string }>;
  },
) {
  const deadline = AbortSignal.timeout(job.timeout);
  const active = AbortSignal.any([signal, deadline]);
  const ipc = job.probe && channel(job.probe, active);
  const proc = Bun.spawn([process.execPath, fileURLToPath(job.url), store, job.steps ?? "", ...(job.args ?? [])], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdout: "pipe",
    stderr: "pipe",
    ...ipc,
    killSignal: "SIGKILL",
    signal: active,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(ipc?.onExit);
  if (proc.signalCode && signal.aborted) throw new Error(`${job.name} aborted by the caller`);
  if (proc.signalCode && deadline.aborted) throw new Error(`${job.name} timed out after ${job.timeout / 1000}s`);
  if (proc.signalCode) throw new Error(`${job.name} killed by ${proc.signalCode}`);
  const reply = job.decode(stdout);
  if (Option.isNone(reply)) throw new Error(`${job.name} failed: ${stderr.trim().slice(-1000) || "no output"}`);
  if ("error" in reply.value) throw new Error(reply.value.error);
  return reply.value;
}

export const readProviderStats = (store: string, signal: AbortSignal, steps = stepsFile) =>
  readStats<ProviderStats>(store, signal, { name: "provider stats", url: import.meta.url, timeout, steps, decode });

if (import.meta.main) {
  try {
    const [, , file, steps] = process.argv;
    if (!file || !steps) throw new Error("usage: stats.ts <opencode.db> <steps.db>");
    process.stdout.write(JSON.stringify(providerStats(file, steps)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
