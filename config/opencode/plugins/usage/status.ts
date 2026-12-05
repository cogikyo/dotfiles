import { exempt, verdict } from "./burn.ts";
import { inspectProviderCache, type ProviderCacheView } from "./cache.ts";
import { describe, overclock, readOverrides, targets, type Overclock } from "./overclock.ts";
import { usageProviderList } from "./providers.ts";
import type { Projection } from "./rpc.ts";
import { expiryMS, type Resets } from "./types.ts";

export async function renderUsageStatus(now = Date.now()) {
  const overrides = await readOverrides(now);
  const providers = await Promise.all(
    usageProviderList.map(async (provider) => ({
      provider,
      view: await inspectProviderCache(provider.id, provider.staleAfterMS, now),
    })),
  );

  return [
    "Cached provider headroom (read-only; stale/error/unknown values are not current):",
    ...providers.map(({ provider, view }) =>
      renderProviderStatus(
        provider.label,
        view,
        now,
        targets.includes(provider.id) ? overclock(view.resets, overrides[provider.id], now) : undefined,
      ),
    ),
  ].join("\n");
}

export function renderProviderStatus(label: string, view: ProviderCacheView, now = Date.now(), clock?: Overclock) {
  const fetched = view.fetchedAt ? new Date(view.fetchedAt).toISOString() : "?";
  const windows = view.windows.length
    ? view.windows.map((window) => renderWindow(view, window, now)).join("; ")
    : "windows=?";
  const resets = view.resets ? ` | resets: ${renderResets(view.resets, now)}` : "";
  const overclocked = clock ? ` | overclock: ${describe(clock)}` : "";
  return `${label} [${providerState(view)}] fetched=${fetched} age=${formatAge(view.ageMS)} | ${windows}${resets}${overclocked}`;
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
    const { balance, rate } = window.units;
    const units = current ? `balance=${balance.toFixed(2)}u rate=${rate.toFixed(2)}/h` : "balance=? rate=?";
    return `${window.label} remaining=${remaining} ${units}`;
  }
  if (!window.resetAt) return `${window.label} remaining=${remaining} reset=? (?)`;
  const proximity = formatProximity(Date.parse(window.resetAt) - now);
  const burn = exempt(window) ? "" : ` ${renderBurn(current ? window.projection : undefined, now)}`;
  return `${window.label} remaining=${remaining} reset=${window.resetAt} (${proximity})${burn}`;
}

function renderBurn(projection: Projection | undefined, now: number) {
  if (!projection) return "burn=?";
  const { basis, rate, span, percent, runOut } = projection;
  const burn = `burn=${Number(rate.toPrecision(2))}%/h lookback=${formatDuration(span)} basis=${basis}`;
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
