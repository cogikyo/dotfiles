import { inspectProviderCache, type ProviderCacheView } from "../usage/cache.ts";
import { claudeAccounts } from "./accounts.ts";

export const staleAfter = 10 * 60_000;
export const quotaDelay = 30_000;
const hold = 15 * 60_000;

export type Availability = {
  id: string;
  age?: number;
  known: boolean;
  capped: number[];
  reset?: number;
  weekly: number;
  headroom?: { label: string; left: number; reset: number };
};

export type ClaudeAccount = (typeof claudeAccounts)[keyof typeof claudeAccounts];

export const all: readonly ClaudeAccount[] = Object.values(claudeAccounts);

const ids = all.map(({ id }) => id);

export const mains = all.filter((account) => account.main);

const CAPS = Symbol.for("opencode.anthropic.caps");
const EXHAUSTED = Symbol.for("opencode.anthropic.exhausted");
const host = globalThis as typeof globalThis & { [CAPS]?: Map<string, number>; [EXHAUSTED]?: Map<string, number> };
const caps = (host[CAPS] ??= new Map());
const exhausted = (host[EXHAUSTED] ??= new Map());

export function recordLimit(sessionID: string, until?: number) {
  if (until === undefined) {
    exhausted.delete(sessionID);
    return;
  }
  const now = Date.now();
  for (const [id, expiry] of exhausted) if (expiry <= now) exhausted.delete(id);
  exhausted.set(sessionID, until);
}

export const limited = (sessionID: string) => (exhausted.get(sessionID) ?? 0) > Date.now();

export function cap(id: string, until: number) {
  caps.set(id, until);
}

export function cappedUntil(id: string, now = Date.now()) {
  const until = caps.get(id) ?? 0;
  return until > now ? until : undefined;
}

function fresh({ ageMS, windows, issue }: ProviderCacheView) {
  return !issue || (issue === "error" && ageMS !== undefined && ageMS <= staleAfter && windows.length > 0);
}

async function availability(id: string, modelID: string, now = Date.now(), hourly = 100): Promise<Availability> {
  const view = await inspectProviderCache(id, staleAfter, now);
  const { ageMS: age, windows: raw, issue } = view;
  const scoped = modelID
    .split("-")
    .find((part) => part !== "claude")?.[0]
    ?.toUpperCase();
  const windows = raw
    .filter(({ label }) => label === "H" || label === "W" || label === scoped)
    .map((window) => ({
      label: window.label,
      left:
        window.postReset || window.usedPercent === undefined
          ? undefined
          : (window.label === "H" ? hourly : 100) - window.usedPercent,
      reset: window.resetAt ? Date.parse(window.resetAt) : Infinity,
    }));
  const known = windows.filter((window) => window.left !== undefined);
  const weekly = known.find((window) => window.label === "W");
  const [tightest] = known.toSorted((a, b) => a.left! - b.left!);
  const live = cappedUntil(id, now);
  const full = fresh(view) ? known.filter((window) => window.left! <= 0).map((window) => window.reset) : [];
  const reset = Math.max(...full);
  return {
    id,
    age,
    known: !issue && windows.length > 0 && known.length === windows.length,
    capped: live === undefined ? full : [...full, live],
    reset: !issue && reset >= (live ?? now) ? reset : undefined,
    weekly: weekly?.reset ?? Infinity,
    headroom: tightest && { label: tightest.label, left: Math.max(0, tightest.left!), reset: tightest.reset },
  };
}

export function survey(modelID: string, now = Date.now(), hourly: Record<string, number> = {}) {
  return Promise.all(ids.map((id) => availability(id, modelID, now, hourly[id])));
}

export const reopens = (account: Availability) => Math.max(...account.capped);

export function ranked(list: Availability[]) {
  const trend = (account: Availability) => Number(account.id === claudeAccounts.trend.id);
  return list
    .filter((account) => !account.capped.length)
    .toSorted((a, b) => Number(b.known) - Number(a.known) || trend(b) - trend(a) || a.weekly - b.weekly);
}

export async function pick(modelID: string, accounts: readonly ClaudeAccount[] = all) {
  const byID = new Map<string, ClaudeAccount>(accounts.map((account) => [account.id, account]));
  const list = (await survey(modelID)).filter((usage) => byID.has(usage.id));
  const open =
    ranked(list.filter((usage) => byID.get(usage.id)?.main))[0] ??
    ranked(list.filter((usage) => !byID.get(usage.id)?.main))[0];
  const usage = open ?? list.toSorted((a, b) => reopens(a) - reopens(b))[0];
  return { account: byID.get(usage.id)!, capped: !open };
}

export async function capped(response: Response, id: string, modelID: string, now = Date.now()) {
  if (response.status !== 429) return undefined;
  const future = (time: number | undefined) =>
    time !== undefined && Number.isFinite(time) && time > now ? time : undefined;
  const rejected = response.headers.get("anthropic-ratelimit-unified-status") === "rejected";
  const delay = Number.parseInt(response.headers.get("retry-after") ?? "", 10) * 1000;
  const usage = await availability(id, modelID, now);
  const cached = usage.capped.length ? reopens(usage) : undefined;
  if (!rejected && !(delay > quotaDelay) && cached === undefined) return undefined;
  return (
    future(Number(response.headers.get("anthropic-ratelimit-unified-reset")) * 1000) ??
    future(cached) ??
    now + (delay > quotaDelay ? delay : hold)
  );
}
