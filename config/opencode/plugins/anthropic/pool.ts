import { inspectProviderCache, type ProviderCacheView } from "../usage/cache.ts";
import { byPace, pace, type Pace } from "../usage/pace.ts";
import { claudeAccounts } from "./accounts.ts";
import {
  inspectClaudeAccounts,
  type ClaudeAccountState,
  type InactiveReason,
  type InspectOptions,
} from "./inactive.ts";

export const staleAfter = 10 * 60_000;
export const quotaDelay = 30_000;
const hold = 15 * 60_000;

export type Availability = {
  id: string;
  age?: number;
  known: boolean;
  roomAt?: number;
  inactive: boolean;
  inactiveReason?: InactiveReason;
  capped: number[];
  reset?: number;
  weekly: number;
  pace?: Pace;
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

function applicable(raw: ProviderCacheView["windows"], modelID: string, hourly: number) {
  const scoped = modelID
    .split("-")
    .find((part) => part !== "claude")?.[0]
    ?.toUpperCase();
  return raw
    .filter(({ label }) => label === "H" || label === "W" || label === scoped)
    .map((window) => ({
      label: window.label,
      usedPercent: window.usedPercent,
      left:
        window.postReset || window.usedPercent === undefined
          ? undefined
          : (window.label === "H" ? hourly : 100) - window.usedPercent,
      reset: window.resetAt ? Date.parse(window.resetAt) : Infinity,
    }));
}

async function availability(
  id: string,
  modelID: string,
  now = Date.now(),
  hourly = 100,
  state?: ClaudeAccountState,
): Promise<Availability> {
  if (state !== undefined && !state.active) {
    return {
      id,
      age: undefined,
      known: false,
      inactive: true,
      inactiveReason: state.reason,
      capped: [],
      reset: undefined,
      weekly: Infinity,
    };
  }
  const view = await inspectProviderCache(id, staleAfter, now);
  const { ageMS: age, issue } = view;
  const windows = applicable(view.windows, modelID, hourly);
  const known = windows.filter((window) => window.left !== undefined);
  const weekly = known.find((window) => window.label === "W");
  const current = fresh(view) ? known : [];
  const [tightest] = current.toSorted((a, b) => a.left! - b.left!);
  const live = cappedUntil(id, now);
  const full = current.filter((window) => window.left! <= 0).map((window) => window.reset);
  const reset = Math.max(...full);
  const complete = !issue && windows.length > 0 && known.length === windows.length;
  return {
    id,
    age,
    known: complete,
    roomAt: complete && !full.length && !live ? view.fetchedAt : undefined,
    inactive: false,
    capped: live === undefined ? full : [...full, live],
    reset: !issue && reset >= (live ?? now) ? reset : undefined,
    weekly: weekly?.reset ?? Infinity,
    pace: complete ? await pace(id, weekly, now) : undefined,
    headroom: tightest && { label: tightest.label, left: Math.max(0, tightest.left!), reset: tightest.reset },
  };
}

export async function survey(
  modelID: string,
  now = Date.now(),
  hourly: Record<string, number> = {},
  inspect?: InspectOptions,
) {
  const states =
    !inspect && process.env.OPENCODE_SESSION_ID ? undefined : await inspectClaudeAccounts({ ...inspect, now });
  return Promise.all(ids.map((id) => availability(id, modelID, now, hourly[id], states?.get(id))));
}

export const reopens = (account: Availability) => Math.max(...account.capped);

function automatic(a: Availability, b: Availability) {
  return byPace(a, b) || Number(b.known) - Number(a.known);
}

function manual(a: Availability, b: Availability) {
  return Number(b.known) - Number(a.known) || a.weekly - b.weekly;
}

const main = (usage: Availability) => Number(mains.some(({ id }) => id === usage.id));
const byReset = (a: Availability, b: Availability) => reopens(a) - reopens(b);

export function anchor(list: Availability[], serving: Availability) {
  if (main(serving)) return serving.id;
  return list.filter((account) => !account.inactive && main(account)).toSorted(byReset)[0]?.id ?? serving.id;
}

export function ranked(list: Availability[], target: "root" | "child" = "child", compare = automatic) {
  return list
    .filter((account) => !account.inactive && !account.capped.length)
    .toSorted((a, b) => (target === "root" && main(b) - main(a)) || compare(a, b));
}

export async function pick(
  modelID: string,
  accounts: readonly ClaudeAccount[] = all,
  mode: "launch" | "manual" = "manual",
  previous?: string,
) {
  const byID = new Map<string, ClaudeAccount>(accounts.map((account) => [account.id, account]));
  const list = (await survey(modelID)).filter((usage) => byID.has(usage.id));
  const active = list.filter((usage) => !usage.inactive);
  const compare = mode === "launch" ? automatic : manual;
  const available = ranked(active, "root", compare);
  const open = available.find((usage) => usage.id === previous) ?? available[0];
  const usage = open ?? active.toSorted(byReset)[0] ?? list[0];
  return {
    account: byID.get(usage.id)!,
    anchor: anchor(active, usage),
    capped: !open && active.length > 0,
    inactive: active.length === 0,
  };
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
