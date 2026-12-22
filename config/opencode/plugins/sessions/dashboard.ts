import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { pricing } from "./pricing.ts";
import { Dashboard, modelLimit, seriesLimit } from "./rpc.ts";
import {
  add,
  amount,
  bucket,
  empty,
  inventory,
  links,
  order,
  parse,
  readStats,
  tokens,
  type Session,
  type Step,
} from "./stats.ts";

const minute = 60_000;
const periods = [
  ["hour", 0, 5],
  ["1h", 60, 5],
  ["8h", 480, 15],
  ["24h", 1440, 60],
  ["7d", 10080, 360],
  ["30d", 43200, 1440],
] as const;

type Row = { id: string; session: string; created: number; data: string };
type Model = ReturnType<typeof empty> & { provider_id: string; model_id: string; series: number[] };

const approved = [
  /^(openai|cursor|opencode)\/gpt-(6\.[23]-astra|6\.2-sol|5\.[24])$/u,
  /^(agy|google|google-ai-plan|cursor)\/gemini-4-(neon|hydrogen|carbon)$/u,
  /^agy\/gemini-helium$/u,
  /^(claude|anthropic|anthropic-personal|anthropic-cullyn|cursor|opencode)\/claude-(opus-5-[56]|sonnet-5-[56]|fable-5-2)$/u,
  /^(xai|cursor)\/grok-4\.7$/u,
  /^opencode-go\/(deepseek-v4\.1-flash|glm-5\.4)$/u,
];

function modelKey(step: Step) {
  const id = step.data.model?.id;
  if (typeof id !== "string" || id.length > 64) return;
  const key = `${step.provider === "gemini" ? "agy" : step.provider}/${id}`;
  if (approved.some((pattern) => pattern.test(key))) return key;
}

const earlier = `
  SELECT id, session_id AS session, time_created AS created, data
  FROM session_message
  WHERE session_id IN (SELECT id FROM session_v2 WHERE parent_id IS NULL AND time_updated >= ?1)
    AND type = 'assistant' AND time_created < ?1 AND time_updated >= ?1
  ORDER BY time_created`;
const recent = `
  SELECT id, session_id AS session, time_created AS created, data
  FROM session_message
  WHERE time_created >= ?1 AND time_created < ?2 AND type = 'assistant'
  ORDER BY time_created`;
const firstTool = `
  SELECT min(coalesce(json_extract(data, '$.time.created'), -1)) AS started
  FROM session_part WHERE message_id = ?1 AND type = 'tool'`;

function* rows(db: Database, from: number, now: number) {
  yield* db.query<Row, [number]>(earlier).iterate(from);
  yield* db.query<Row, [number, number]>(recent).iterate(from, now);
}

function span([period, minutes, size]: (typeof periods)[number], now: number) {
  const from = minutes ? now - minutes * minute : now - (now % (60 * minute));
  const width = size * minute;
  return {
    period,
    from,
    width,
    bins: Array.from({ length: Math.ceil((now - from) / width) }, () => ({
      ...empty(),
      assistant_ms: 0,
      unreported_steps: 0,
      deferred_steps: 0,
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

function modelRow(model: Model, rank: number) {
  const { provider_id, model_id, series } = model;
  return {
    provider_id,
    model_id,
    ...bucket(model),
    series: rank < seriesLimit && series.every(Number.isSafeInteger) ? series : undefined,
  };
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
      .map(modelRow),
    bins: s.bins.map((bin) => ({
      ...bucket(bin),
      assistant_ms: bin.assistant_ms,
      unreported_steps: bin.unreported_steps,
      deferred_steps: bin.deferred_steps,
    })),
  };
}

function stop(step: Step, created: number, now: number, tool: () => number | null) {
  const { streamed, completed } = step.data.time ?? {};
  if (streamed === undefined || completed === undefined) return;
  if (!Number.isSafeInteger(streamed) || !Number.isSafeInteger(completed)) return;
  if (streamed < created || streamed > completed || completed > now) return;
  const end = Math.min(streamed, tool() ?? Infinity, inlineTool(step));
  if (Number.isSafeInteger(end) && end >= created) return end;
}

function inlineTool(step: Step) {
  let first = Infinity;
  for (const part of step.data.content ?? []) {
    if (part.type === "tool") first = Math.min(first, part.time?.created ?? -1);
  }
  return first;
}

function coverage({ data, usage, native }: Step) {
  const counts = [usage.input, usage.output, usage.reasoning, usage.cache?.read, usage.cache?.write];
  if (counts.some((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) return "reported";
  if (native && data.finish === "tool-calls") return "deferred";
  if (data.time && !data.time.completed && !data.finish) return "deferred";
  if (native && !data.native?.usage && data.finish === "stop" && Number.isSafeInteger(data.time?.completed))
    return "recovered";
  return "unreported";
}

function recover(step: Step, estimate: ReturnType<typeof pricing>): Step {
  const { output, reasoning, cache } = step.data.tokens ?? {};
  const counts = {
    input_tokens: 0,
    output_tokens: amount(output),
    reasoning_tokens: amount(reasoning),
    cache_read_tokens: amount(cache?.read),
    cache_write_tokens: 0,
  };
  return { ...step, ...counts, ...estimate(step.provider, step.data.model?.id, counts) };
}

type Interval = { created: number; start: number; end?: number; usage: ReturnType<typeof coverage>; key?: string };

function recordUsage(s: Span, step: Step, { created, usage, key }: Interval) {
  const index = Math.floor((created - s.from) / s.width);
  const bin = s.bins[index];
  if (usage === "deferred") {
    bin.deferred_steps++;
    return;
  }
  if (usage !== "reported") bin.unreported_steps++;
  if (usage === "unreported" && (step.native || !step.cost_usd)) return;
  add(bin, step);
  if (!key) return;
  const model = s.models.getOrInsertComputed(key, () => {
    const [provider_id, model_id] = key.split("/");
    return { ...empty(), provider_id, model_id, series: Array<number>(s.bins.length).fill(0) };
  });
  add(model, step);
  model.series[index] += tokens(step);
}

function record(s: Span, step: Step, session: Session, interval: Interval) {
  const { created, start, end } = interval;
  const { id, parent } = session;
  if (created >= s.from) {
    recordUsage(s, step, interval);
    (parent === null ? s.roots : s.children).add(id);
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
    at = next;
  }
}

function fit(output: Dashboard): Dashboard {
  const fits = () => Buffer.byteLength(JSON.stringify({ output })) <= 256 * 1024;
  if (fits()) return output;
  const windows = output.windows.map((w) => ({
    ...w,
    models: w.models?.map(({ series: _, ...model }) => model),
  }));
  output = { ...output, windows };
  if (fits()) return output;
  return { ...output, windows: windows.map(({ models: _, ...w }) => w) };
}

export const dashboard = (file: string, now = Date.now()): Dashboard =>
  opened(file, (db) => {
    const observed_at = new Date(now).toISOString();
    const spans = periods.map((period) => span(period, now));
    const from = Math.min(...spans.map((s) => s.from));
    db.run("BEGIN");
    try {
      const { known } = inventory(db.query<Session, []>(links).all());
      const estimate = pricing(db, observed_at.slice(0, 10));
      const tool = db.query<{ started: number | null }, [string]>(firstTool);
      const until = new Map<string, number>();
      for (const row of rows(db, from, now)) {
        const { session: id, created } = row;
        const session = known.get(id);
        if (!session || (session.fork !== null && created < session.created)) continue;
        const parsed = parse(row.data, estimate);
        if (!parsed) continue;
        const usage = coverage(parsed);
        const step = usage === "recovered" ? recover(parsed, estimate) : parsed;
        const root = session.parent === null;
        const end = root ? stop(step, created, now, () => tool.get(row.id)?.started ?? null) : undefined;
        const start = Math.max(created, until.get(id) ?? created);
        if (end !== undefined && end > start) until.set(id, end);
        const interval = { created, start, end, usage, key: modelKey(step) } as const;
        for (const s of spans) record(s, step, session, interval);
      }
      return fit({ observed_at, windows: spans.map(finish) });
    } finally {
      db.run("ROLLBACK");
    }
  });

const Reply = Schema.Union([Dashboard, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

export const readDashboard = (store: string, signal: AbortSignal) =>
  readStats<Dashboard>(store, signal, { name: "dashboard", url: import.meta.url, timeout: 30_000, decode });

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(dashboard(process.argv[2])));
  } catch {
    process.stdout.write(JSON.stringify({ error: "dashboard query failed" }));
  }
}
