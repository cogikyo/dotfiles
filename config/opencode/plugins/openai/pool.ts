import { inspectProviderCache, type ProviderCacheView } from "../usage/cache.ts";
import { complete, falling, readLimits, type Account } from "../usage/openai.ts";
import { usageProviders, type UsageProviderSpec } from "../usage/providers.ts";
import type { ProviderUsage, UsageWindow } from "../usage/types.ts";

const cut = 95;
const reserve = 1;
const resetTolerance = 60_000;
const { openai, openaiTrend } = usageProviders;

type Window = { label: string; usedPercent: number; reset?: number; expires: number; at: number };
export type Signal = { windows: UsageWindow[]; balance?: number; blocked?: boolean; blockedUntil?: number };
export type State = {
  provider?: string;
  inFlight: number;
  windows: Map<string, Window>;
  until: number;
  balance?: number;
  balanceAt: number;
  checked: number;
  invalidated: number;
  revision: number;
  checking?: Promise<boolean>;
};

const key = Symbol.for("opencode.openai.guard");
const host = globalThis as typeof globalThis & { [key]?: Map<string, State> };
const states = (host[key] ??= new Map());

function stateFor(account: string) {
  let state = states.get(account);
  if (!state) {
    state = { inFlight: 0, windows: new Map(), until: 0, balanceAt: 0, checked: 0, invalidated: 0, revision: 0 };
    states.set(account, state);
  }
  return state;
}

function valid(windows: UsageWindow[], now: number) {
  return (
    windows.length > 0 &&
    windows.every(
      ({ usedPercent, resetAt }) =>
        usedPercent !== undefined && usedPercent >= 0 && (resetAt === undefined || Date.parse(resetAt) > now),
    )
  );
}

function keep(last: Window, next: Window) {
  const moved = next.reset && last.reset ? next.reset - last.reset : 0;
  if (next.at <= last.at && moved < -resetTolerance) return true;
  if (next.usedPercent >= last.usedPercent) return false;
  return next.at < last.at || (last.expires > next.at && moved <= resetTolerance);
}

function highest(windows: UsageWindow[]) {
  const readings = new Map<string, UsageWindow & { usedPercent: number }>();
  for (const { label, usedPercent, resetAt } of windows) {
    if (usedPercent === undefined) continue;
    const prior = readings.get(label);
    if (!prior || usedPercent > prior.usedPercent) readings.set(label, { label, usedPercent, resetAt });
  }
  return readings.values();
}

function update(state: State, windows: UsageWindow[], at: number) {
  const changes = [];
  for (const { label, usedPercent, resetAt } of highest(windows)) {
    const last = state.windows.get(label);
    const reset = resetAt ? Date.parse(resetAt) : last?.reset;
    const expires = reset ?? at + openai.staleAfterMS;
    const next = { label, usedPercent, reset, expires, at };
    if (last && keep(last, next)) continue;
    state.windows.set(label, next);
    if (last && usedPercent !== last.usedPercent)
      changes.push({ window: label, usedPercent, delta: usedPercent - last.usedPercent });
  }
  return changes;
}

export function observe(state: State, signal: Signal, at = Date.now()) {
  const { windows, balance, blockedUntil } = signal;
  const changes = update(state, windows, at);
  state.until = Math.max(state.until, blockedUntil ?? 0);
  if (signal.blocked || (at >= state.balanceAt && falling(state.balance, balance))) {
    const resets = [...state.windows.values()].map((item) => item.expires);
    state.until = Math.max(state.until, resets.length ? Math.min(...resets) : at + openai.staleAfterMS);
  }
  if (balance !== undefined && at >= state.balanceAt) {
    state.balance = balance;
    state.balanceAt = at;
  }
  return changes;
}

async function refresh(id: string, state: State, login: Account, previous?: ProviderUsage["codex"]) {
  const read = async () => {
    const started = Date.now();
    const revision = state.revision;
    const data = await readLimits(id, login, 3000, previous).catch(() => undefined);
    if (revision !== state.revision || started < state.invalidated) return;
    if (!data || "note" in data) return false;
    const windows = [...data.windows, ...data.codex.extra];
    if (!valid(windows, Date.now())) return false;
    state.provider = id;
    state.checked = Date.now();
    observe(state, { ...data.codex, windows }, state.checked);
    return true;
  };
  return (await read()) ?? (await read()) ?? false;
}

export function invalidate(state: State) {
  state.revision++;
  state.invalidated = Date.now();
  state.checked = 0;
}

function fresh(state: State, now: number) {
  return state.checked > 0 && state.checked >= state.invalidated && now - state.checked <= openai.staleAfterMS;
}

function expire(state: State, now: number) {
  for (const [label, window] of state.windows) {
    if (window.expires > now) continue;
    state.invalidated = Math.max(state.invalidated, window.expires);
    state.windows.delete(label);
  }
  if (state.until && state.until <= now) {
    state.invalidated = Math.max(state.invalidated, state.until);
    state.until = 0;
  }
}

function newer(state: State, view: ProviderCacheView | undefined, now: number) {
  return state.checked > Math.max(view?.fetchedAt ?? 0, view?.failedAt ?? 0) && fresh(state, now);
}

function cached(id: string, state: State, view: ProviderCacheView | undefined, now: number) {
  const at = view?.fetchedAt ?? 0;
  if (newer(state, view, now) && complete(id, [...state.windows.values()])) return true;
  if (!view || view.issue || at <= state.invalidated || !complete(id, view.windows)) return false;
  const windows = [...view.windows, ...(view.codex?.extra ?? [])];
  if (!valid(windows, now)) return false;
  state.checked = at;
  observe(state, { ...view.codex, windows }, at);
  return true;
}

export async function inspect(spec: UsageProviderSpec, login?: Account) {
  const view = await inspectProviderCache(spec.id, spec.staleAfterMS);
  const now = Date.now();
  if (!login && (view.account || view.issue === "missing")) {
    const current = [...states.values()].find((item) => item.provider === spec.id && newer(item, view, now));
    if (current) return current;
  }
  const account = login?.account ?? view.account;
  if (!account) return;
  const state = stateFor(account);
  expire(state, now);
  const matched = account === view.account ? view : undefined;
  if (cached(spec.id, state, matched, now)) return state;
  if (!login) return;
  state.checking ??= refresh(spec.id, state, login, matched?.codex).finally(() => {
    state.checking = undefined;
  });
  if (await state.checking) return state;
}

export function capacity(state: State) {
  const windows = [...state.windows.values()].toSorted((a, b) => b.usedPercent - a.usedPercent);
  const tightest = windows[0];
  const now = Date.now();
  const closed = windows.filter(({ usedPercent }) => usedPercent >= cut);
  const reset = closed.length ? Math.max(...closed.map((window) => window.reset ?? Infinity)) : undefined;
  const left = cut - (tightest?.usedPercent ?? 100) - state.inFlight * reserve;
  const open = fresh(state, now) && left > 0 && state.until <= now && windows.every((window) => window.expires > now);
  return { open, left, tightest, reset };
}

export async function survey() {
  return Promise.all(
    [openai, openaiTrend].map(async (spec) => {
      const state = await inspect(spec);
      return state && Object.assign({ label: spec.label }, capacity(state));
    }),
  );
}
