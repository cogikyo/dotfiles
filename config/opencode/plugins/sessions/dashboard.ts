import { Schema } from "effect";
import { pricing } from "./pricing.ts";
import { Dashboard, modelLimit } from "./rpc.ts";
import { add, bucket, empty, inventory, order, priced, readStats, tokens, type Step } from "./stats.ts";
import { current, native, overlapping, stepsFile, StepTableError, type Row, type Session } from "./steps.ts";

const minute = 60_000;
const periods = [
  ["hour", 0, 5],
  ["1h", 60, 5],
  ["8h", 480, 15],
  ["24h", 1440, 60],
  ["7d", 10080, 360],
  ["30d", 43200, 1440],
] as const;

type Model = ReturnType<typeof empty> & {
  provider_id: string;
  model_id: string;
  series: number[];
  missed: number[];
  read: number[];
  usd: number[];
};

const approved = [
  /^(openai|cursor|opencode)\/gpt-(6\.[23]-astra|6\.2-sol|5\.[24])$/u,
  /^(agy|google|google-ai-plan|cursor)\/gemini-4-(neon|hydrogen|carbon)$/u,
  /^agy\/gemini-helium$/u,
  /^(claude|anthropic|anthropic-personal|anthropic-cullyn|cursor|opencode)\/claude-(opus-5-[56]|sonnet-5-[56]|fable-5-2)$/u,
  /^(xai|cursor)\/grok-4\.7$/u,
  /^opencode-go\/(deepseek-v4\.1-flash|glm-5\.4)$/u,
];

function modelKey({ provider, model }: Step) {
  if (model === null || model.length > 64) return;
  const key = `${provider === "gemini" ? "agy" : provider}/${model}`;
  if (approved.some((pattern) => pattern.test(key))) return key;
}

function span([period, minutes, size]: (typeof periods)[number], now: number) {
  const from = minutes ? now - minutes * minute : now - (now % (60 * minute));
  const width = size * minute;
  return {
    period,
    from,
    width,
    stacked: minutes >= 480,
    bins: Array.from({ length: Math.ceil((now - from) / width) }, () => ({
      ...empty(),
      assistant_ms: 0,
      unreported_steps: 0,
      deferred_steps: 0,
      sessions: new Set<string>(),
      subagents: new Set<string>(),
    })),
    roots: new Set<string>(),
    children: new Set<string>(),
    durations: new Map<string, number>(),
    models: new Map<string, Model>(),
    steps: 0,
    untimed: 0,
  };
}

type Span = ReturnType<typeof span>;

function timelines({ series, missed, read, usd, ...model }: Model, stacked: boolean) {
  if (!series.every(Number.isSafeInteger)) return;
  if (!stacked) return { series };
  const costed = model.estimate_usd > 0 || model.unpriced_tokens < tokens(model);
  const micro = costed ? usd.map((value) => Math.round(value * 1e6)) : undefined;
  return { series, missed, read, micro_usd: micro?.every(Number.isSafeInteger) ? micro : undefined };
}

function modelRow(model: Model, stacked: boolean) {
  const { provider_id, model_id } = model;
  return { provider_id, model_id, ...bucket(model), ...timelines(model, stacked) };
}

function finish(s: Span) {
  const times = Array.from(s.durations.values()).toSorted((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const median = times.length ? (times[middle] + times[Math.floor((times.length - 1) / 2)]) / 2 : 0;
  return {
    period: s.period,
    sessions: s.roots.size,
    subagents: s.children.size,
    steps: s.steps,
    untimed_steps: s.untimed,
    timed: times.length,
    median_ms: Math.round(median),
    models: Array.from(s.models.values())
      .toSorted((a, b) => tokens(b) - tokens(a) || order(a.provider_id, b.provider_id) || order(a.model_id, b.model_id))
      .slice(0, modelLimit)
      .map((model) => modelRow(model, s.stacked)),
    bins: s.bins.map((bin) => ({
      ...bucket(bin),
      assistant_ms: bin.assistant_ms,
      unreported_steps: bin.unreported_steps,
      deferred_steps: bin.deferred_steps,
      ...(s.stacked && { sessions: bin.sessions.size, subagents: bin.subagents.size }),
    })),
  };
}

function stop({ created, streamed, completed, tool, inline_tool }: Step, now: number) {
  if (streamed === null || completed === null) return;
  if (streamed < created || streamed > completed || completed > now) return;
  const end = Math.min(streamed, tool ?? Infinity, inline_tool ?? Infinity);
  if (Number.isSafeInteger(end) && end >= created) return end;
}

function recover(row: Row, estimate: ReturnType<typeof pricing>): Step {
  const counts = {
    input_tokens: 0,
    output_tokens: row.recovered_output,
    reasoning_tokens: row.recovered_reasoning,
    cache_read_tokens: row.recovered_cache_read,
    cache_write_tokens: 0,
  };
  return { ...row, ...counts, ...estimate(row.provider, row.model, counts) };
}

type Interval = { start: number; end?: number; key?: string };

const zeros = (s: Span) => Array<number>(s.bins.length).fill(0);

function recordUsage(s: Span, step: Step, key?: string) {
  if (step.created < s.from) return;
  const index = Math.floor((step.created - s.from) / s.width);
  const bin = s.bins[index];
  if (step.coverage === "deferred") {
    bin.deferred_steps++;
    return;
  }
  if (step.coverage !== "reported") bin.unreported_steps++;
  if (step.coverage === "unreported" && (native(step.provider) || !step.cost_usd)) return;
  add(bin, step);
  if (!key) return;
  const model = s.models.getOrInsertComputed(key, () => {
    const [provider_id, model_id] = key.split("/");
    return { ...empty(), provider_id, model_id, series: zeros(s), missed: zeros(s), read: zeros(s), usd: zeros(s) };
  });
  add(model, step);
  model.series[index] += tokens(step);
  model.missed[index] += step.input_tokens + step.cache_write_tokens;
  model.read[index] += step.cache_read_tokens;
  model.usd[index] += step.estimate_usd;
}

function record(s: Span, step: Step, session: Session, interval: Interval) {
  const { created } = step;
  const { start, end, key } = interval;
  const { id, parent } = session;
  if (created >= s.from) {
    recordUsage(s, step, key);
    const bin = s.bins[Math.floor((created - s.from) / s.width)];
    (parent === null ? s.roots : s.children).add(id);
    (parent === null ? bin.sessions : bin.subagents).add(id);
    s.steps++;
    if (parent === null && end === undefined) s.untimed++;
  }
  if (end === undefined || (created < s.from && end <= s.from)) return;
  let at = Math.max(s.from, start);
  if (end < at) return;
  s.roots.add(id);
  s.durations.set(id, (s.durations.get(id) ?? 0) + end - at);
  while (at < end) {
    const i = Math.floor((at - s.from) / s.width);
    const next = Math.min(end, s.from + (i + 1) * s.width);
    s.bins[i].assistant_ms += next - at;
    s.bins[i].sessions.add(id);
    at = next;
  }
}

function fit(output: Dashboard): Dashboard {
  const fits = () => Buffer.byteLength(JSON.stringify({ output })) <= 256 * 1024;
  if (fits()) return output;
  let windows = output.windows.map((w) => ({
    ...w,
    models: w.models?.map(({ missed: _, read: __, micro_usd: ___, ...model }) => model),
  }));
  output = { ...output, windows };
  if (fits()) return output;
  windows = windows.map((w) => ({ ...w, models: w.models?.map(({ series: _, ...model }) => model) }));
  output = { ...output, windows };
  if (fits()) return output;
  return { ...output, windows: windows.map(({ models: _, ...w }) => w) };
}

function collect(
  spans: Span[],
  rows: Iterable<Row>,
  known: Map<string, Session>,
  context: { estimate: ReturnType<typeof pricing>; from: number; now: number },
) {
  const { estimate, from, now } = context;
  const until = new Map<string, number>();
  for (const row of rows) {
    const { session: id, created } = row;
    if (row.source === "grok") {
      const step = priced(row, estimate);
      const key = modelKey(step);
      for (const s of spans) recordUsage(s, step, key);
      continue;
    }
    const session = known.get(id);
    if (!session || (session.fork !== null && created < session.created)) continue;
    if (created < from && Math.min(session.updated, row.updated) < from) continue;
    const step = (row.coverage === "recovered" ? recover : priced)(row, estimate);
    const end = session.parent === null ? stop(step, now) : undefined;
    const start = Math.max(created, until.get(id) ?? created);
    if (end !== undefined && end > start) until.set(id, end);
    const interval = { start, end, key: modelKey(step) };
    for (const s of spans) record(s, step, session, interval);
  }
}

export function dashboard(file: string, steps: string, now = Date.now()): Dashboard {
  const observed_at = new Date(now).toISOString();
  const spans = periods.map((period) => span(period, now));
  const from = Math.min(...spans.map((s) => s.from));
  const { sessions, estimate, rows } = current(file, steps, now, (source, table, list, deadline) => ({
    sessions: list,
    estimate: pricing(source, observed_at.slice(0, 10)),
    rows: overlapping(table, { from, to: now, deadline }),
  }));
  collect(spans, rows, inventory(sessions).known, { estimate, from, now });
  return fit({ observed_at, windows: spans.map(finish) });
}

const Reply = Schema.Union([Dashboard, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

export const readDashboard = (store: string, signal: AbortSignal, steps = stepsFile) =>
  readStats<Dashboard>(store, signal, { name: "dashboard", url: import.meta.url, timeout: 30_000, steps, decode });

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(dashboard(process.argv[2], process.argv[3])));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ error: error instanceof StepTableError ? error.message : "dashboard query failed" }),
    );
  }
}
