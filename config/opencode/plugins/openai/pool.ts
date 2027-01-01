import { inspectProviderCache, type ProviderCacheView } from "../usage/cache.ts";
import { complete, falling, protectedLogin, readLimits, sampleTime, type Account, type Spec } from "../usage/openai.ts";
import { byPace, pace } from "../usage/pace.ts";
import { usageProviders } from "../usage/providers.ts";
import { HOUR_MS, WEEK_MS, type Billing, type Codex, type UsageWindow } from "../usage/types.ts";

const resetTolerance = 10 * 60_000;
const nearLimit = 99;
const maxAge = 15_000;
const readTimeout = 3000;
const retryDelay = 200;
const rateBackoff = 60_000;
const { openai, openaiTrend } = usageProviders;
export const interrupted = "OpenAI protected cut";

type Window = { label: string; usedPercent: number; reset?: number; expires: number; at: number };
type Cap = { at: number; expires: number; through: number; full: boolean };
type Source = "poll" | "forward" | "stale";
type Limits = Awaited<ReturnType<typeof readLimits>>;
type Trigger = "100%" | "limit reached" | "seat spend rose" | "usage limit" | "unknown usage";
type Flight = { login: Account; log: (trigger: Trigger, interrupted: number) => void };
export type Signal = { windows: UsageWindow[]; billing?: Billing; blocked?: boolean; quota?: boolean };
export type State = {
  spec: Spec;
  flights: Map<AbortController, Flight>;
  timer?: ReturnType<typeof setTimeout>;
  due: number;
  retryAt: number;
  balanceRead: number;
  windows: Map<string, Window>;
  caps?: Map<string, Cap>;
  sides: Map<string, string>;
  limit?: { trigger: Trigger; until: number; at: number };
  seat: { used: number; at: number }[];
  billing: Billing;
  creditsAt: number;
  balanceAt: number;
  seatAt: number;
  checked: number;
  primary: boolean;
  failed: { at: number; next: number };
  invalidated: number;
  now: number;
  beforeRollback?: number;
  checking?: Promise<void>;
};

const key = Symbol.for("opencode.openai.logins");
const host = globalThis as typeof globalThis & { [key]?: Map<string, State> };
const states = (host[key] ??= new Map());

function stateFor(account: string, spec: Spec) {
  let state = states.get(account);
  if (!state) {
    state = {
      spec,
      flights: new Map(),
      due: 0,
      retryAt: 0,
      balanceRead: 0,
      windows: new Map(),
      sides: new Map(),
      seat: [],
      billing: {},
      creditsAt: 0,
      balanceAt: 0,
      seatAt: 0,
      checked: 0,
      primary: false,
      failed: { at: 0, next: 0 },
      invalidated: 0,
      now: 0,
    };
    states.set(account, state);
  }
  if (spec.protected) state.spec = spec;
  expire(state, Date.now());
  return state;
}

function valid(spec: Spec, data: Sample, windows: UsageWindow[], now: number) {
  if (data.usable === false || !complete(spec, data.windows, data.primary)) return false;
  return windows.every(
    ({ usedPercent, resetAt }) =>
      usedPercent !== undefined && usedPercent >= 0 && (resetAt === undefined || Date.parse(resetAt) > now),
  );
}

function supersedes(last: Window | Cap, next: Window, source: Source) {
  if (source === "stale" || !next.reset) return false;
  const cap = "full" in last;
  if ((cap || last.usedPercent >= nearLimit) && (source !== "poll" || next.at <= last.at)) return false;
  const reset = cap ? last.through : last.reset;
  if (reset && next.reset - reset >= resetTolerance) return true;
  return source === "poll" && Math.floor(next.at) - Math.floor(last.at) >= resetTolerance;
}

function asCap({ at, reset, usedPercent }: Window): Cap {
  const expires = reset ?? Infinity;
  return { at, expires, through: expires, full: usedPercent >= 100 };
}

function hold(state: State, label: string, cap: Cap) {
  const caps = (state.caps ??= new Map());
  const last = caps.get(label);
  cap.through = Math.max(cap.through, state.windows.get(label)?.reset ?? 0);
  if (last) {
    cap.at = Math.max(last.at, cap.at);
    cap.expires = Math.max(last.expires, cap.expires);
    cap.through = Math.max(last.through, cap.through);
    cap.full ||= last.full;
  }
  caps.set(label, cap);
}

function reconcile(state: State, next: Window, source: Source) {
  const cap = state.caps?.get(next.label);
  if (!cap) return;
  if (next.usedPercent >= cutoff(state.spec)) cap.at = Math.max(cap.at, next.at);
  else if (supersedes(cap, next, source)) state.caps?.delete(next.label);
}

function conflicts(last: Window, next: Window) {
  return last.reset !== undefined && (!next.reset || Math.abs(last.reset - next.reset) >= resetTolerance);
}

function merge(state: State, next: Window, source: Source) {
  const { label, usedPercent } = next;
  const last = state.windows.get(label);
  const replace = !last || supersedes(last, next, source);
  if (last && conflicts(last, next)) {
    if (usedPercent >= nearLimit && (!replace || next.expires < last.expires)) hold(state, label, asCap(next));
    if (!replace) return last;
  }
  reconcile(state, next, source);
  if (replace) return next;
  if (usedPercent < last.usedPercent || (usedPercent === last.usedPercent && next.at <= last.at)) return last;
  if (last.usedPercent >= nearLimit && next.expires < last.expires) hold(state, label, asCap(last));
  next.at = Math.max(last.at, next.at);
  return next;
}

function highest(state: State, windows: UsageWindow[]) {
  const readings = new Map<string, UsageWindow & { usedPercent: number }>();
  for (const window of windows) {
    const { usedPercent, resetAt } = window;
    if (usedPercent === undefined) continue;
    const label = state.sides.get(window.label) ?? window.label;
    const prior = readings.get(label);
    if (!prior || usedPercent > prior.usedPercent) readings.set(label, { label, usedPercent, resetAt });
  }
  return readings.values();
}

function update(state: State, windows: UsageWindow[], at: number, source: Source) {
  const changes = [];
  for (const { label, usedPercent, resetAt } of highest(state, windows)) {
    const last = state.windows.get(label);
    const reset = resetAt ? Date.parse(resetAt) : undefined;
    const expires = reset ?? (usedPercent >= cutoff(state.spec) ? Infinity : at + openai.staleAfterMS);
    if (expires <= state.now) continue;
    const next = { label, usedPercent, reset, expires, at };
    const reading = merge(state, next, source);
    state.windows.set(label, reading);
    if (last && reading.usedPercent !== last.usedPercent)
      changes.push({ window: label, usedPercent, delta: usedPercent - last.usedPercent });
  }
  return changes;
}

export function invalidate(state: State) {
  state.invalidated = sampleTime(state.checked);
}

const beforeRollback = (state: State) => state.beforeRollback ?? 0;

function expire(state: State, now: number) {
  if (now < state.now) {
    state.beforeRollback = Math.max(beforeRollback(state), state.now);
    state.checked = state.balanceRead = 0;
    state.failed = { at: 0, next: 0 };
    invalidate(state);
    state.creditsAt = state.seatAt = state.balanceAt = 0;
    state.seat = [];
    state.retryAt = Math.min(state.retryAt, now + rateBackoff);
    if (state.limit) state.limit.at = 0;
  }
  for (const readings of [state.windows, state.caps]) {
    if (!readings) continue;
    for (const [label, window] of readings) {
      if (now < state.now || !window.at) window.at = now;
      if ("usedPercent" in window && window.usedPercent >= cutoff(state.spec))
        window.expires = window.reset ?? Infinity;
      if (window.expires > now) continue;
      if (window.expires > state.checked) {
        invalidate(state);
        state.primary = false;
      }
      readings.delete(label);
    }
  }
  state.now = now;
  if (state.limit && state.limit.until <= now) {
    invalidate(state);
    state.limit = undefined;
  }
}

function fresh(state: State, guarded: boolean, now: number, staleAfter?: number) {
  if (guarded && now < state.retryAt) return false;
  const age = staleAfter ?? (guarded ? interval(state) : state.spec.staleAfterMS);
  return state.checked > state.failed.at && now - Math.floor(state.checked) < age;
}

function current(state: State, live: boolean) {
  const overlap = beforeRollback(state) - Math.floor(state.checked);
  if (overlap >= 0 && overlap <= maxAge) return false;
  return fresh(state, live || protectedLogin(state.spec, state.billing), state.now);
}

function cutoff(spec: Spec) {
  return spec.id === openaiTrend.id ? nearLimit : 100;
}

function stops(state: State, guarded: boolean) {
  const closed = Array.from(state.caps?.values() ?? []).filter((cap) => cap.full || cutoff(state.spec) === nearLimit);
  for (const window of state.windows.values()) {
    if (window.usedPercent >= cutoff(state.spec)) closed.push(asCap(window));
  }
  const limit = guarded || state.limit?.trigger === "usage limit" ? state.limit : undefined;
  const reset = closed.length ? Math.max(...closed.map((cap) => cap.expires)) : limit?.until;
  const trigger: Trigger | undefined = closed.some((cap) => cap.full) ? "100%" : limit?.trigger;
  return { closed: closed.length > 0, trigger, reset };
}

export function capacity(state: State, staleAfter?: number) {
  const now = Date.now();
  expire(state, now);
  const windows = [...state.windows.values()].toSorted((a, b) => b.usedPercent - a.usedPercent);
  const guarded = protectedLogin(state.spec, state.billing);
  const known = fresh(state, guarded, now, staleAfter) && complete(state.spec, windows, state.primary);
  const stop = stops(state, guarded);
  const tightest = known ? windows[0] : undefined;
  const left = tightest && !stop.closed ? cutoff(state.spec) - tightest.usedPercent : 0;
  const trigger = stop.trigger ?? (guarded && !known ? "unknown usage" : undefined);
  return { open: !stop.closed && !trigger, guarded, trigger, left, tightest, reset: stop.reset };
}

function interrupt(state: State, trigger: Trigger) {
  const first = state.flights.values().next().value;
  if (!first) return;
  const active = [...state.flights.keys()];
  first.log(trigger, active.length);
  for (const controller of active) controller.abort(new Error(interrupted));
}

function interval(state: State) {
  return state.caps?.size || [...state.windows.values()].some((window) => window.usedPercent >= nearLimit)
    ? 5000
    : 10_000;
}

function poll(state: State) {
  if (!state.flights.size || !protectedLogin(state.spec, state.billing)) {
    clearTimeout(state.timer);
    state.timer = undefined;
    return;
  }
  if (state.checking) return;
  const due = Math.floor(state.checked) + interval(state);
  if (state.timer && state.due === due) return;
  clearTimeout(state.timer);
  state.due = due;
  const delay = Math.max(0, due - Date.now());
  state.timer = setTimeout(() => {
    state.timer = undefined;
    const flight = state.flights.values().next().value;
    if (!flight || !protectedLogin(state.spec, state.billing)) return;
    void refresh(state, flight.login);
  }, delay);
  state.timer.unref();
}

export function track(state: State, flight: Flight) {
  const controller = new AbortController();
  state.flights.set(controller, flight);
  poll(state);
  const finish = () => {
    if (state.flights.delete(controller) && !state.flights.size) poll(state);
  };
  controller.signal.addEventListener("abort", finish, { once: true });
  return { signal: controller.signal, finish };
}

function rising(state: State, used: number, at: number) {
  if (at < (state.seat.at(-1)?.at ?? 0)) return false;
  const start = at - 2 * interval(state);
  state.seat = state.seat.filter((sample) => sample.at >= start);
  const rose = state.seat.length > 0 && state.seat.every((sample) => used > sample.used);
  state.seat.push({ used, at });
  return rose;
}

function block(state: State, trigger: Trigger, at: number) {
  const resets = [...state.windows.values()].map((item) => item.expires);
  const until = resets.length ? Math.min(...resets) : at + state.spec.staleAfterMS;
  state.limit = { trigger, until, at };
}

function limits(state: State, signal: Signal, at: number) {
  if (at < state.checked || at < (state.limit?.at ?? 0)) return;
  if (signal.quota) return block(state, "usage limit", at);
  const used = signal.billing?.spent;
  const spent = used !== undefined && rising(state, used, at);
  if (protectedLogin(state.spec, state.billing)) {
    if (signal.blocked) return block(state, "limit reached", at);
    if (spent) return block(state, "seat spend rose", at);
  }
  if (state.limit && at > state.limit.at && clears(state.limit.trigger, signal)) state.limit = undefined;
}

function clears(trigger: Trigger, signal: Signal) {
  if (signal.blocked) return false;
  if (trigger === "seat spend rose") return signal.billing?.spent !== undefined;
  return signal.windows.length && signal.windows.every((window) => (window.usedPercent ?? 100) < 100);
}

function apply(state: State, signal: Signal & { at: number; source: Source }, changes?: Changes) {
  expire(state, Date.now());
  const { at, source } = signal;
  const delta = update(state, signal.windows, at, source);
  changes?.push(...delta);
  const dropped = updateBilling(state, signal.billing, at);
  limits(state, signal, at);
  const { guarded, trigger } = capacity(state);
  if (guarded && trigger && trigger !== "unknown usage") interrupt(state, trigger);
  poll(state);
  return dropped;
}

function updateBilling(state: State, billing: Billing | undefined, at: number) {
  if (!billing) return false;
  if (billing.credits !== undefined && at >= state.creditsAt) {
    state.billing.credits = billing.credits;
    state.creditsAt = at;
  }
  if (billing.seatBlocked !== undefined && at >= state.seatAt) {
    state.billing.seatBlocked = billing.seatBlocked;
    state.seatAt = at;
  }
  if (billing.balance === undefined || at < state.balanceAt) return false;
  const dropped = falling(state.billing.balance, billing.balance);
  state.billing.balance = billing.balance;
  state.balanceAt = at;
  return dropped;
}

export type Changes = ReturnType<typeof update>;

export function observe(state: State, signal: Signal, changes: Changes) {
  const dropped = apply(state, { ...signal, at: sampleTime(state.checked), source: "forward" }, changes);
  const flight = state.flights.values().next().value;
  if (flight && ((dropped && balanceDue(state)) || capacity(state).trigger === "unknown usage"))
    void refresh(state, flight.login);
}

function balanceDue(state: State) {
  const now = Date.now();
  if (now - state.balanceRead < interval(state)) return false;
  state.balanceRead = now;
  return true;
}

function sides(state: State, windows: UsageWindow[]) {
  const seen = new Set<string>();
  for (const { label } of windows) {
    const prefix = label.slice(0, label.lastIndexOf(":") + 1);
    const side = `${prefix}${seen.has(prefix) ? "secondary" : "primary"}`;
    seen.add(prefix);
    state.sides.set(side, label);
    const cap = state.caps?.get(side);
    if (cap) {
      state.caps?.delete(side);
      hold(state, label, cap);
    }
    const unknown = state.windows.get(side);
    if (unknown) {
      state.windows.delete(side);
      state.windows.set(label, merge(state, { ...unknown, label }, "stale"));
    }
  }
}

type Sample = { windows: UsageWindow[]; codex?: Codex; usable?: boolean; primary: boolean; fetchedAt?: number };

function snapshot(state: State, data: Sample, origin: Source) {
  const now = Date.now();
  expire(state, now);
  const { extra = [], blocked, sampledAt, spent, ...billing } = data.codex ?? {};
  const at = sampledAt ?? data.fetchedAt ?? sampleTime();
  if (Math.floor(at) > now) return false;
  const windows = [...data.windows, ...extra];
  const usable = valid(state.spec, data, windows, now);
  const live = origin === "poll";
  let source: Source = "stale";
  if (usable && at >= state.checked) {
    sides(state, windows);
    state.checked = at;
    state.primary = data.primary;
    if (state.invalidated <= at) state.invalidated = 0;
    if (sampledAt !== undefined && current(state, live)) source = origin;
  }
  apply(state, {
    at,
    source,
    windows: usable ? windows : windows.filter((window) => (window.usedPercent ?? 0) >= cutoff(state.spec)),
    blocked,
    billing: live && spent !== undefined ? { ...billing, spent } : billing,
  });
  return usable;
}

function failure(state: State, at: number, next = 0) {
  if (at < state.checked || Math.floor(at) > Date.now()) return;
  if (at >= state.failed.at) state.failed = { at, next };
  if (capacity(state).trigger === "unknown usage") interrupt(state, "unknown usage");
}

function received(state: State, data: Limits) {
  if ("windows" in data) return snapshot(state, data, "poll");
  if (data.note === "429") {
    state.retryAt = Date.now() + rateBackoff;
    if (protectedLogin(state.spec, state.billing)) interrupt(state, "unknown usage");
    return true;
  }
  return false;
}

function transient(data: Limits) {
  return data.note === "unavailable" || data.note?.startsWith("5");
}

async function read(state: State, login: Account) {
  const now = Date.now();
  expire(state, now);
  const guarded = protectedLogin(state.spec, state.billing);
  const start = guarded && state.flights.size && state.checked ? Math.floor(state.checked) : now;
  const deadline = start + maxAge;
  if (now < state.retryAt || now >= deadline) {
    if (guarded) interrupt(state, "unknown usage");
    return;
  }
  const attempt = (at: number) => readLimits(state.spec, login, Math.min(readTimeout, deadline - at));
  const data = await attempt(now);
  if (received(state, data)) return;
  if (!guarded || !transient(data)) return failure(state, data.sampledAt);
  const next = now + interval(state);
  if (deadline - Date.now() <= retryDelay) return failure(state, data.sampledAt, next);
  await new Promise((resolve) => setTimeout(resolve, retryDelay));
  const retry = Date.now();
  if (data.sampledAt < state.checked || retry < state.retryAt) return;
  if (retry >= deadline) return failure(state, data.sampledAt, next);
  const second = await attempt(retry);
  if (!received(state, second)) failure(state, second.sampledAt, next);
}

function refresh(state: State, login: Account) {
  state.checking ??= read(state, login).finally(() => {
    state.checking = undefined;
    poll(state);
  });
  return state.checking;
}

export function report(spec: Spec, login: Account, data: Limits) {
  const state = stateFor(login.account, spec);
  if (received(state, data) || data.sampledAt < state.checked) return;
  if (state.flights.size && protectedLogin(spec, state.billing)) void refresh(state, login);
  else failure(state, data.sampledAt);
}

function cached(state: State, view: ProviderCacheView, spec: Spec) {
  const at = view.codex?.sampledAt ?? view.fetchedAt ?? 0;
  const { failedAt = 0 } = view;
  const after = beforeRollback(state);
  const source = view.issue || view.error || failedAt >= at ? "stale" : "forward";
  if (at > Math.max(state.checked, after) && !snapshot(state, { ...view, primary: spec.protected }, source))
    failure(state, at);
  if (failedAt <= after || failedAt < state.checked || failedAt > Date.now()) return;
  if (failedAt > state.failed.at) state.failed = { at: failedAt, next: 0 };
  if (view.error === "429") state.retryAt = Math.max(state.retryAt, failedAt + rateBackoff);
}

export async function inspect(spec: Spec, login: Account) {
  const view = await inspectProviderCache(spec.id, spec.staleAfterMS);
  const state = stateFor(login.account, spec);
  if (view.account === login.account) cached(state, view, spec);
  const room = capacity(state);
  if (room.guarded && state.failed.at >= state.checked && Date.now() < state.failed.next) return state;
  const needsRead = state.limit ? sampleTime() - state.limit.at >= interval(state) : !room.tightest;
  if (state.invalidated || needsRead) {
    const checking = refresh(state, login);
    if (room.guarded) await checking;
  }
  return state;
}

function weeklySample(spec: Spec, view: ProviderCacheView) {
  if (view.codex?.blocked !== false) return;
  const { sampledAt, extra } = view.codex;
  const now = Date.now();
  if (!sampledAt || !view.fetchedAt || Math.floor(sampledAt) > view.fetchedAt || view.fetchedAt > now) return;
  if ((view.failedAt ?? 0) >= sampledAt) return;
  const windows = [...view.windows, ...extra];
  if (!valid(spec, { ...view, primary: true }, windows, now)) return;
  if (windows.some(({ usedPercent }) => (usedPercent ?? 100) >= cutoff(spec))) return;
  const weekly = view.windows.find(({ label }) => label === "W");
  if (!weekly?.resetAt || weekly.period !== WEEK_MS) return;
  const next = Date.parse(weekly.resetAt);
  const started = next - WEEK_MS;
  if (sampledAt - started >= 60_000) return { sampledAt, next, started };
}

export async function refills() {
  const checks = await Promise.all(
    [openai, openaiTrend].map(async (spec) => {
      const view = await inspectProviderCache(spec.id, spec.staleAfterMS);
      if (!view.account || view.issue || view.error) return;
      const sample = weeklySample(spec, view);
      if (!sample) return;
      const { sampledAt, next, started } = sample;
      const state = stateFor(view.account, spec);
      if (state.spec.id !== spec.id) return;
      cached(state, view, spec);
      return (at: number, reset: number) => {
        if (started <= at + 1000 || Date.now() - sampledAt >= spec.staleAfterMS || next - reset < resetTolerance)
          return;
        const room = capacity(state, spec.staleAfterMS);
        if (!room.open || !room.left || state.invalidated || state.limit || state.checked < sampledAt) return;
        const live = state.windows.get("W")?.reset;
        if (live && Math.abs(live - next) <= 1000) return Math.floor(sampledAt);
      };
    }),
  );
  return (at: number, reset: number) => {
    if (reset <= Date.now() || reset - at <= 5 * HOUR_MS) return;
    return Math.max(...checks.map((check) => check?.(at, reset) ?? 0)) || undefined;
  };
}

export async function survey(logins: { spec: Spec; account?: string }[] = [{ spec: openai }, { spec: openaiTrend }]) {
  const now = Date.now();
  const list = await Promise.all(
    logins.map(async ({ spec, account }) => {
      const view = await inspectProviderCache(spec.id, spec.staleAfterMS);
      if (!account) {
        if (view.account === null) return;
        const live = [...states].find(
          ([, state]) =>
            state.spec.id === spec.id &&
            (!view.account || state.checked > Math.max(view.fetchedAt ?? 0, view.failedAt ?? 0)),
        );
        account = live?.[0] ?? view.account;
      }
      if (!account)
        return {
          id: spec.id,
          account,
          label: spec.label,
          open: !spec.protected,
          roomAt: undefined,
          left: 0,
          tightest: undefined,
          reset: undefined,
          pace: undefined,
        };
      const state = stateFor(account, spec);
      const matched = view.account === account && spec.id === state.spec.id;
      if (matched) cached(state, view, spec);
      const room = capacity(state, spec.staleAfterMS);
      const roomAt = room.open && room.tightest ? state.checked : undefined;
      const weekly = roomAt ? state.windows.get("W") : undefined;
      return {
        ...room,
        roomAt,
        id: state.spec.id,
        account,
        label: state.spec.label,
        pace: await pace(state.spec.id, weekly, now),
      };
    }),
  );
  return list
    .filter((item) => item !== undefined)
    .toSorted((a, b) => byPace(a, b) || Number(!!b.tightest) - Number(!!a.tightest));
}

export const leader = (logins: Awaited<ReturnType<typeof survey>>) => logins.find((login) => login.open && login.pace);
