import type { Database } from "bun:sqlite";
import type { Kpis } from "../rpc.ts";
import { history, type Result } from "./events.ts";
import { minute, type Span, type Task } from "./spans.ts";

export const day = minute * 1440;
export const beginning = Date.parse("2026-12-27T12:00:00-08:00");
const periods = [
  ["8h", day / 3, 8],
  ["24h", day, 6],
  ["7d", 7 * day, 7],
  ["30d", 30 * day, 10],
] as const;
type Phase = { from: number; to: number; bins: number; width: number };
const iso = (at: number) => new Date(at).toISOString();
const minutes = (ms: number) => Math.round(ms / minute);
const zeros = (bins: number) => Array<number>(bins).fill(0);

function median(values: number[]) {
  if (!values.length) return -1;
  values.sort((a, b) => a - b);
  return minutes((values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2);
}

function counts({ from, to, width, bins }: Phase, rows: Result[]) {
  const values = Array.from({ length: bins }, () => [] as number[]);
  let out = 0;
  for (const { at, value } of rows) {
    if (at < from || at >= to) continue;
    if (value === null) out++;
    else values[Math.floor((at - from) / width)].push(value);
  }
  return { values, n: values.map((items) => items.length), out };
}

function rate(phase: Phase, rows: Result[]) {
  const { values, n, out } = counts(phase, rows);
  return { k: values.map((items) => items.reduce((sum, v) => sum + v, 0)), n, out };
}

function duration(phase: Phase, rows: Result[]) {
  const { values, n, out } = counts(phase, rows);
  const middle = median(values.flat());
  return { n, mid: values.map(median), out, ...(middle >= 0 && { median: middle }) };
}

function idle({ from, to, width, bins }: Phase, spans: Span[]) {
  const k = zeros(bins);
  const n = zeros(bins);
  let out = 0;
  for (const { start, end, status } of spans) {
    if (status === "hold") continue;
    let at = Math.max(from, start);
    while (at < Math.min(to, end)) {
      const i = Math.floor((at - from) / width);
      const next = Math.min(end, from + (i + 1) * width);
      if (status === "out") out += next - at;
      else {
        n[i] += next - at;
        if (status === "idle" && end - start > 20 * minute) k[i] += next - at;
      }
      at = next;
    }
  }
  return { k: k.map(minutes), n: n.map(minutes), out: minutes(out) };
}

function totals(table: Database, since: number) {
  const star: Result[] = [],
    workflow: Result[] = [],
    done: Result[] = [],
    repair: Result[] = [],
    turnaround: Result[] = [];
  const spans: Span[] = [];
  const list = table.query<Span, [string]>("SELECT start,end,status FROM spans WHERE session=?");
  for (const { id, task, created, closed } of table.query<Task, []>("SELECT * FROM roots").all()) {
    const events = history(table, id);
    star.push(...events.star);
    workflow.push(...events.workflow);
    done.push(...events.done);
    repair.push(...events.repair);
    if (!task) continue;
    const rows = list.all(id);
    spans.push(...rows);
    const { accepted } = events;
    if (!closed && !accepted) continue;
    const at = accepted?.at ?? closed!;
    if (!accepted || created < since || task < 0) {
      turnaround.push({ at, value: null });
      continue;
    }
    let elapsed = accepted.offer - created;
    for (const { start, end, status } of rows)
      if (status === "hold") elapsed -= Math.max(0, Math.min(end, accepted.offer) - start);
    turnaround.push({ at, value: elapsed < 0 ? null : elapsed });
  }
  return { star, workflow, done, repair, turnaround, spans };
}

export function windows(table: Database, now: number, since: number, ready: boolean): Kpis {
  const t = totals(table, since);
  const start = ready ? beginning : now;
  const early = iso(start);
  const later = iso(since);
  return {
    version: 1,
    observed_at: iso(now),
    since: { star: early, workflow: early, done: early, repair: early, turnaround: later, idle: later },
    windows: periods.map(([period, size, bins]) => {
      function compare<T>(began: number, read: (phase: Phase) => T): { now?: T; prev?: T } {
        const phase = (to: number) => read({ from: to - size, to, bins, width: size / bins });
        if (began > now - size) return {};
        const current = phase(now);
        return began > now - size * 2 ? { now: current } : { now: current, prev: phase(now - size) };
      }
      return {
        period,
        kpis: {
          star: compare(start, (p) => rate(p, t.star)),
          workflow: compare(start, (p) => rate(p, t.workflow)),
          done: compare(start, (p) => rate(p, t.done)),
          repair: compare(start, (p) => rate(p, t.repair)),
          turnaround: compare(since, (p) => duration(p, t.turnaround)),
          idle: compare(since, (p) => idle(p, t.spans)),
        },
      };
    }),
  };
}
