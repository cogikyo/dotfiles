import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { pricing } from "./pricing.ts";
import { Dashboard } from "./rpc.ts";
import { add, bucket, empty, inventory, links, parse, readStats, type Session, type Step } from "./stats.ts";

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
    steps: 0,
    untimed: 0,
  };
}

type Span = ReturnType<typeof span>;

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
  return "unreported";
}

function record(
  s: Span,
  step: Step,
  session: Session,
  interval: { created: number; start: number; end?: number; usage: ReturnType<typeof coverage> },
) {
  const { created, start, end } = interval;
  const { id, parent } = session;
  if (created >= s.from) {
    const bin = s.bins[Math.floor((created - s.from) / s.width)];
    if (interval.usage === "reported") add(bin, step);
    else if (interval.usage === "deferred") bin.deferred_steps++;
    else {
      bin.unreported_steps++;
      if (!step.native) bin.estimate_usd += step.cost_usd;
    }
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
        const step = parse(row.data, estimate);
        if (!step) continue;
        const root = session.parent === null;
        const end = root ? stop(step, created, now, () => tool.get(row.id)?.started ?? null) : undefined;
        const start = Math.max(created, until.get(id) ?? created);
        if (end !== undefined && end > start) until.set(id, end);
        const interval = { created, start, end, usage: coverage(step) } as const;
        for (const s of spans) record(s, step, session, interval);
      }
      return { observed_at, windows: spans.map(finish) };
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
