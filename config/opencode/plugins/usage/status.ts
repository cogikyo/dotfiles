import { bytes } from "../workflow/rpc.ts";
import { exempt, formatDaily, verdict } from "./burn.ts";
import { inspectProviderCache, type ProviderCacheView } from "./cache.ts";
import { deepseek, freeBlock, freeRoutes, readFree, subq } from "./free.ts";
import { guidance } from "./guidance.ts";
import { isTarget, overclocked } from "./overclock.ts";
import { usageProviderList, type UsageProviderSpec } from "./providers.ts";
import { readRouting } from "./routing.ts";
import type {
  Projection,
  Status,
  StatusHeldReset,
  StatusOverclock,
  StatusProjection,
  StatusProvider,
  StatusResets,
  StatusWindow,
} from "./rpc.ts";
import { expiryMS, type HeldReset, type Resets } from "./types.ts";

const MIN_TIME_MS = Date.UTC(2000, 0);
const MAX_TIME_MS = Date.UTC(2100, 0);
const MAX_HELD_RESETS = 32;
const SAFE_RESET_NOTE = /^unread(?:: [a-z0-9_-]{1,32})?$/;

async function inspectAll(now: number) {
  const on = await overclocked(now);
  return Promise.all(
    usageProviderList.map(async (provider) => {
      const view = await inspectProviderCache(provider.id, provider.staleAfterMS, now);
      const overclock = isTarget(provider.id) ? on.includes(provider.id) : undefined;
      return { provider, view, overclock };
    }),
  );
}

export async function readUsageStatus(now = Date.now()): Promise<Status> {
  const [providers, routing] = await Promise.all([inspectAll(now), readRouting(now)]);
  const status = {
    observedAt: isoTime(now) ?? new Date().toISOString(),
    providers: providers.map(({ provider, view, overclock }) => providerStatus(provider, view, now, overclock)),
  };
  if (!routing) return status;
  const result = { ...status, routing };
  return bytes(result) <= 32 * 1024 ? result : status;
}

export function providerStatus(
  provider: UsageProviderSpec,
  view: ProviderCacheView,
  now = Date.now(),
  overclock?: boolean,
): StatusProvider {
  if (view.issue === "inactive") {
    return {
      id: provider.id,
      label: provider.label,
      ...(provider.host ? { host: provider.host } : {}),
      fresh: false,
      issue: "inactive",
      staleAfterMS: provider.staleAfterMS,
      windows: [],
    };
  }
  const fetchedAt = isoTime(view.fetchedAt);
  const staleAt = view.fetchedAt !== undefined ? isoTime(view.fetchedAt + provider.staleAfterMS) : undefined;
  const resets = view.resets ? statusResets(view.resets, now) : undefined;
  const effective = overclock === undefined ? undefined : statusOverclock(overclock);
  return {
    id: provider.id,
    label: provider.label,
    ...(provider.host ? { host: provider.host } : {}),
    fresh: view.issue === undefined,
    ...(view.issue ? { issue: view.issue } : {}),
    ...(fetchedAt ? { fetchedAt } : {}),
    ...(view.ageMS !== undefined ? { ageMS: view.ageMS } : {}),
    staleAfterMS: provider.staleAfterMS,
    ...(staleAt ? { staleAt } : {}),
    windows: view.windows.map((window) => statusWindow(view, window)),
    ...(resets ? { resets } : {}),
    ...(effective ? { overclock: effective } : {}),
  };
}

function statusWindow(view: ProviderCacheView, window: ProviderCacheView["windows"][number]): StatusWindow {
  const current = !view.issue && !window.postReset;
  const resetAt = window.resetAt ? isoTime(Date.parse(window.resetAt)) : undefined;
  const projection = current && !exempt(window) && window.projection ? statusProjection(window.projection) : undefined;
  return {
    label: window.label,
    current,
    postReset: window.postReset,
    ...(current && window.usedPercent !== undefined ? { usedPercent: window.usedPercent } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(window.period !== undefined ? { period: window.period } : {}),
    ...(current && window.units ? { units: window.units } : {}),
    ...(projection ? { projection } : {}),
  };
}

function statusProjection(projection: Projection): StatusProjection | undefined {
  const outcome = verdict(projection);
  if (!outcome) return undefined;
  const runOutAt = isoTime(projection.runOut);
  return {
    basis: projection.basis,
    rate: projection.rate,
    spanMS: projection.span,
    percent: projection.percent,
    ...(runOutAt ? { runOutAt } : {}),
    verdict: outcome,
  };
}

function statusHeldReset(reset: HeldReset): StatusHeldReset | undefined {
  if (!Number.isInteger(reset.count) || reset.count <= 0) return undefined;
  if (reset.expiresAt === undefined) return { kind: reset.kind, count: reset.count };
  const expiresAt = isoTime(Date.parse(reset.expiresAt));
  return expiresAt ? { kind: reset.kind, count: reset.count, expiresAt } : undefined;
}

function statusResets(resets: Resets, now: number): StatusResets {
  const fetchedAt = isoTime(resets.fetchedAt);
  if (resets.note !== undefined) {
    const note = SAFE_RESET_NOTE.test(resets.note) ? resets.note : "unread";
    return { held: [], ...(fetchedAt ? { fetchedAt } : {}), note };
  }
  const held = resets.held
    .filter((reset) => expiryMS(reset) > now)
    .map(statusHeldReset)
    .filter((reset) => reset !== undefined)
    .slice(0, MAX_HELD_RESETS);
  return { held, ...(fetchedAt ? { fetchedAt } : {}) };
}

function statusOverclock(on: boolean): StatusOverclock {
  return on ? { on, source: "manual" } : { on, source: "none" };
}

function isoTime(ms: number | undefined) {
  if (ms === undefined || !Number.isFinite(ms) || ms < MIN_TIME_MS || ms > MAX_TIME_MS) return undefined;
  return new Date(ms).toISOString();
}

const freeLabels: readonly (readonly [string, string])[] = [
  [deepseek, "DeepSeek Free"],
  [subq, "SubQ"],
];

export async function renderUsageStatus(now = Date.now()) {
  const [providers, free, routing] = await Promise.all([inspectAll(now), readFree(now), readRouting(now)]);

  return [
    "Cached provider headroom (read-only; stale/error/unknown values are not current):",
    ...providers.map(({ provider, view, overclock }) => renderProviderStatus(provider.label, view, now, overclock)),
    ...freeLabels.map(([route, label]) => {
      const block = freeBlock(free, route);
      return `${label} (${route}): ${block ? `${block}; skip the optional seat. No paid fallback.` : "no observed cooldown; an attempt may still fail."}`;
    }),
    ...Object.entries(free ?? {}).flatMap(([id, outcome]) =>
      !freeRoutes.has(id) && outcome.resetAt
        ? [`${id}: observed cooldown until ${new Date(outcome.resetAt).toISOString()}`]
        : [],
    ),
    ...(routing?.note ? [guidance(routing.note)] : []),
  ].join("\n");
}

export function renderProviderStatus(label: string, view: ProviderCacheView, now = Date.now(), overclock?: boolean) {
  if (view.issue === "inactive") return `${label} [inactive]`;
  const fetched = view.fetchedAt ? new Date(view.fetchedAt).toISOString() : "?";
  const windows = view.windows.length
    ? view.windows.map((window) => renderWindow(view, window, now)).join("; ")
    : "windows=?";
  const resets = view.resets ? ` | resets: ${renderResets(view.resets, now)}` : "";
  const clock = overclock === undefined ? "" : ` | overclock: ${overclock ? "on" : "off"}`;
  return `${label} [${providerState(view)}] fetched=${fetched} age=${formatAge(view.ageMS)} | ${windows}${resets}${clock}`;
}

function renderResets(resets: Resets, now: number) {
  if (resets.note) return `? (${resets.note})`;
  const live = resets.held.filter((reset) => expiryMS(reset) > now);
  if (live.length === 0) return "none";
  return live
    .map(({ kind, count, expiresAt }) => {
      const proximity = expiresAt ? ` (${formatProximity(Date.parse(expiresAt) - now)})` : "";
      return `${kind}=${count} expires=${expiresAt ?? "?"}${proximity}`;
    })
    .join("; ");
}

function renderWindow(view: ProviderCacheView, window: ProviderCacheView["windows"][number], now: number) {
  const current = !view.issue && !window.postReset;
  const remaining = current && window.usedPercent !== undefined ? `${Math.round(100 - window.usedPercent)}%` : "?";
  if (window.units) {
    const { balance, rate, total } = window.units;
    const units = current ? `balance=${balance.toFixed(2)}u rate=${rate.toFixed(2)}/h` : "balance=? rate=?";
    const suffix = current && total !== undefined ? ` total=${total.toFixed(2)}u` : "";
    return `${window.label} remaining=${remaining} ${units}${suffix}`;
  }
  if (!window.resetAt) return `${window.label} remaining=${remaining} reset=? (?)`;
  const proximity = formatProximity(Date.parse(window.resetAt) - now);
  const burn = exempt(window) ? "" : ` ${renderBurn(current ? window.projection : undefined, now)}`;
  return `${window.label} remaining=${remaining} reset=${window.resetAt} (${proximity})${burn}`;
}

function renderBurn(projection: Projection | undefined, now: number) {
  if (!projection) return "burn=?";
  const { basis, rate, span, percent, runOut } = projection;
  const burn = `burn=${formatDaily(rate)} lookback=${formatDuration(span)} basis=${basis}`;
  const reset = rate > 0 ? ` used-at-reset=${Math.round(percent)}%` : "";
  const out =
    runOut === undefined ? "" : ` runout=${new Date(runOut).toISOString()} (${formatProximity(runOut - now)})`;
  return `${burn}${reset}${out} verdict=${verdict(projection)}`;
}

function providerState(view: ProviderCacheView) {
  if (view.issue) return view.issue;
  const details: string[] = [];
  if (view.windows.some((window) => window.postReset)) details.push("post-reset");
  if (view.windows.some((window) => window.usedPercent === undefined)) {
    details.push("unknown");
  }
  return details.length ? `fresh+${details.join("+")}` : "fresh";
}

function formatAge(ms: number | undefined) {
  return ms === undefined ? "?" : formatDuration(ms);
}

export function formatProximity(ms: number) {
  if (ms === 0) return "now";
  return ms > 0 ? `in ${formatDuration(ms)}` : `${formatDuration(-ms)} ago`;
}

function formatDuration(ms: number) {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
