import { Option, Schema, type Types } from "effect";
import { fileURLToPath } from "node:url";
import { opened } from "../mail/store.ts";
import { pricing } from "./pricing.ts";
import { conceal, type Link } from "./query.ts";
import { busiest, ProviderID, ProviderStats, type Tokens } from "./rpc.ts";
import { tag } from "./tags.ts";

const hour = 3_600_000;
const timeout = 8_000;

const windows = [
  { label: "24h", hours: 24 },
  { label: "7d", hours: 168 },
] as const;

export type Session = Link & { created: number; archived: number | null; closed: unknown };
type Row = { session: string; created: number; data: string };
type Data = {
  model?: { providerID?: unknown; id?: unknown };
  tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
  native?: { usage?: Data["tokens"] };
  cost?: unknown;
  finish?: string;
  time?: { streamed?: number; completed?: number };
  content?: { type?: string; time?: { created?: number } }[];
};
type Hour = Types.Mutable<ProviderStats["hourly"][number]>;
type Totals = ProviderStats["windows"][number]["totals"];
export type Step = Hour & {
  provider: string;
  cost_usd: number;
  data: Data;
  usage: NonNullable<Data["tokens"]>;
  native: boolean;
};
type Tally = Hour & { steps: number; sessions: Set<string>; subagents: Set<string>; cost_usd: number };

export const links = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_created AS created,
    time_archived AS archived, iif(json_valid(metadata), json_extract(metadata, '$.closed'), NULL) AS closed
  FROM session_v2`;

export const usage = `
  SELECT session_id AS session, time_created AS created, data
  FROM session_message
  WHERE time_created >= ?1 AND time_created <= ?2 AND type = 'assistant'`;

const valid = Schema.is(ProviderID);

export function inventory(sessions: Session[]) {
  const roots = { open: 0, closed: 0 };
  const hidden = conceal(sessions);
  const known = new Map<string, Session>();
  for (const session of sessions) {
    if (hidden.has(session.id)) continue;
    known.set(session.id, session);
    if (session.parent !== null || session.archived !== null) continue;
    const state = tag(session.title ?? undefined)?.state;
    if (state === "archived" || state === "research") continue;
    if (state === "closed" || session.closed) roots.closed++;
    else roots.open++;
  }
  return { known, roots };
}

export const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export function parse(text: string, estimate: ReturnType<typeof pricing>): Step | undefined {
  let data: Data | null;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || !valid(data.model?.providerID)) return undefined;
  const provider = data.model.providerID;
  const native = provider === "agy" || provider === "gemini";
  const raw = (native ? data.native?.usage : data.tokens) ?? {};
  const tokens = {
    input_tokens: amount(raw.input),
    output_tokens: amount(raw.output),
    reasoning_tokens: amount(raw.reasoning),
    cache_read_tokens: amount(raw.cache?.read),
    cache_write_tokens: amount(raw.cache?.write),
  };
  const cost_usd = amount(data.cost);
  const price = cost_usd ? { estimate_usd: cost_usd, unpriced_tokens: 0 } : estimate(provider, data.model.id, tokens);
  return { provider, cost_usd, ...tokens, ...price, data, usage: raw, native };
}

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

function record(tally: Tally, step: Step, session: Session) {
  add(tally, step);
  (session.parent === null ? tally.sessions : tally.subagents).add(session.id);
  tally.steps += 1;
  tally.cost_usd += step.cost_usd;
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

export const providerStats = (file: string, now = Date.now()): ProviderStats =>
  opened(file, (db) => {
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
    db.run("BEGIN");
    try {
      const { known, roots } = inventory(db.query<Session, []>(links).all());
      const estimate = pricing(db, observed_at.slice(0, 10));
      const rows = db.query<Row, [number, number]>(usage).iterate(Math.min(...spans.map((span) => span.from)), now);
      for (const row of rows) {
        const session = known.get(row.session);
        if (!session || (session.fork !== null && row.created < session.created)) continue;
        const step = parse(row.data, estimate);
        if (!step) continue;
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
    } finally {
      db.run("ROLLBACK");
    }
  });

const Reply = Schema.Union([ProviderStats, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

export async function readStats<A extends object>(
  store: string,
  signal: AbortSignal,
  job: {
    name: string;
    url: string;
    timeout: number;
    decode: (text: string) => Option.Option<A | { error: string }>;
  },
) {
  const deadline = AbortSignal.timeout(job.timeout);
  const proc = Bun.spawn([process.execPath, fileURLToPath(job.url), store], {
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
  if (proc.signalCode && signal.aborted) throw new Error(`${job.name} aborted by the caller`);
  if (proc.signalCode && deadline.aborted) throw new Error(`${job.name} timed out after ${job.timeout / 1000}s`);
  if (proc.signalCode) throw new Error(`${job.name} killed by ${proc.signalCode}`);
  const reply = job.decode(stdout);
  if (Option.isNone(reply)) throw new Error(`${job.name} failed: ${stderr.trim().slice(-1000) || "no output"}`);
  if ("error" in reply.value) throw new Error(reply.value.error);
  return reply.value;
}

export const readProviderStats = (store: string, signal: AbortSignal) =>
  readStats<ProviderStats>(store, signal, { name: "provider stats", url: import.meta.url, timeout, decode });

if (import.meta.main) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error("usage: stats.ts <opencode.db>");
    process.stdout.write(JSON.stringify(providerStats(file)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
