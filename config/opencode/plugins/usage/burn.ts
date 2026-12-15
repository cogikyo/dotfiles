import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { cacheDir, writeJSON } from "./cache.ts";
import { usageProviders } from "./providers.ts";
import { Percent, Time, type Period, type Projection } from "./rpc.ts";
import { HOUR_MS, type ProviderAdapter, type UsageWindow } from "./types.ts";

const SAME_RESET_MS = 5 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const DROP_POINTS = 2;
const SPARE_UNDER = 80;
const ROUNDOFF = 1e-9;
export const MIN_ELAPSED = 0.1;

type Verdict = "out" | "track" | "spare";

const Sample = Schema.Struct({
  at: Time,
  used: Percent,
  reset: Time,
  drop: Schema.optional(Schema.Literal(true)),
  proof: Schema.optional(Schema.String),
});
type Sample = typeof Sample.Type;
const isSample = Schema.is(Sample);
const History = Schema.Record(Schema.String, Schema.Array(Sample));
type History = typeof History.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(History));

export function daily(rate: number) {
  return rate * (DAY_MS / HOUR_MS);
}

export function formatDaily(rate: number) {
  return `${daily(rate).toFixed(1)}%/d`;
}

export function sameReset(a: number, b: number) {
  return Math.abs(a - b) <= SAME_RESET_MS;
}

export function verdict(projection: Projection | undefined): Verdict | undefined {
  if (!projection) return undefined;
  if (projection.runOut !== undefined) return "out";
  return projection.percent < SPARE_UNDER - ROUNDOFF ? "spare" : "track";
}

export function exempt(window: Pick<UsageWindow, "period" | "usedPercent">) {
  return brief(window.period) || capped(window.usedPercent);
}

function brief(period: Period | undefined) {
  return typeof period === "number" && period < DAY_MS;
}

function capped(used: number | undefined) {
  return used !== undefined && used >= 100 - ROUNDOFF;
}

export function windowStart(period: Period | undefined, reset: number) {
  if (period === undefined) return undefined;
  return period === "month" ? previousMonth(reset) : reset - period;
}

function previousMonth(reset: number) {
  const start = new Date(reset);
  const day = start.getUTCDate();
  const last = daysIn(start);
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const before = daysIn(start);
  if (day === last && last < before) return undefined;
  start.setUTCDate(Math.min(day, before));
  return start.getTime();
}

function daysIn(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

type Source = Pick<ProviderAdapter, "id" | "account">;

function proof(account: string, id: string, series: string, sample: Sample) {
  const data = JSON.stringify([id, series, sample.at, sample.used, sample.reset]);
  return createHmac("sha256", account).update(data).digest("base64url");
}

function verified(history: History, id: string, account: string, previous?: string | null): History {
  const matched: Record<string, readonly Sample[]> = {};
  for (const [series, samples] of Object.entries(history)) {
    const last = samples.at(-1);
    if (!last) continue;
    const { proof: stored, ...sample } = last;
    if (stored === undefined) {
      if (id !== usageProviders.openai.id || (previous && previous !== account)) continue;
    } else if (stored !== proof(account, id, series, sample)) continue;
    matched[series] = samples.with(samples.length - 1, sample);
  }
  return matched;
}

export async function track({ id, account }: Source, windows: UsageWindow[], at: number, previous?: string | null) {
  const history = await read(id);
  if (!history) return windows;
  const prior = account ? verified(history, id, account, previous) : history;
  const next = { ...log(prior, windows, at) };
  if (account) {
    for (const [series, samples] of Object.entries(next)) {
      const last = samples.at(-1);
      if (last) next[series] = samples.with(samples.length - 1, { ...last, proof: proof(account, id, series, last) });
    }
  }
  await writeJSON(file(id), next).catch(() => undefined);
  return windows.map((window) => {
    const projection = project(next[key(window)] ?? [], window, at);
    return projection ? { ...window, projection } : window;
  });
}

export function log(history: History, windows: readonly UsageWindow[], at: number): History {
  const next = new Map(Object.entries(history).map(([id, samples]) => [id, samples.filter((s) => s.reset > at)]));
  for (const window of windows) {
    const now = current(window, at);
    if (!now) continue;
    const kept = insert(next.get(key(window)) ?? [], now.sample).filter((s) => s.at >= now.start);
    next.set(key(window), thin(kept, now.lookback / 24));
  }
  return Object.fromEntries([...next].filter(([, samples]) => samples.length));
}

export function project(samples: readonly Sample[], window: UsageWindow, at: number): Projection | undefined {
  const now = current(window, at);
  if (!now || capped(now.sample.used)) return undefined;
  const { used, reset } = now.sample;
  const recent = samples.find((s) => s.at >= at - now.lookback);
  const base =
    recent && at - recent.at >= now.lookback / 2
      ? { basis: "recent" as const, ...recent }
      : samples[0]?.drop
        ? { basis: "drop" as const, ...samples[0] }
        : { basis: "reset" as const, at: now.start, used: 0 };
  const span = at - base.at;
  if (base.basis !== "recent" && span < (reset - now.start) * MIN_ELAPSED) return undefined;

  const rate = (Math.max(0, used - base.used) / span) * HOUR_MS;
  const percent = used + (rate * (reset - at)) / HOUR_MS;
  const projection = { basis: base.basis, rate, span, percent };
  if (percent <= 100 + ROUNDOFF) return projection;
  return { ...projection, runOut: at + ((100 - used) / rate) * HOUR_MS };
}

function key(window: UsageWindow) {
  return `${window.label}/${window.period}`;
}

function current(window: UsageWindow, at: number) {
  if (brief(window.period)) return undefined;
  const sample = { at, used: window.usedPercent, reset: Date.parse(window.resetAt ?? "") };
  if (!isSample(sample) || sample.reset <= at) return undefined;
  const start = windowStart(window.period, sample.reset);
  if (start === undefined || start > at) return undefined;
  return { sample, start, lookback: (sample.reset - start) / 7 };
}

function insert(samples: readonly Sample[], latest: Sample): Sample[] {
  const last = samples.at(-1);
  if (!last) return [latest];
  if (last.used - latest.used >= DROP_POINTS - ROUNDOFF) return [{ ...latest, drop: true }];
  return sameReset(last.reset, latest.reset) ? [...samples, latest] : [latest];
}

function thin(samples: readonly Sample[], step: number) {
  const bucket = (sample: Sample) => Math.floor(sample.at / step);
  return samples.filter(
    (sample, i) => i === 0 || i === samples.length - 1 || bucket(sample) !== bucket(samples[i + 1]),
  );
}

async function read(providerID: string): Promise<History | undefined> {
  try {
    return Option.getOrElse(decode(await fs.readFile(file(providerID), "utf8")), () => ({}));
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? {} : undefined;
  }
}

function file(providerID: string) {
  return path.join(cacheDir(), "history", `${providerID}.json`);
}
