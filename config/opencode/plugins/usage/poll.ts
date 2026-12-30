import { track } from "./burn.ts";
import {
  cacheAgeMS,
  isCacheStale,
  readProviderCache,
  withProviderLock,
  writeProviderCache,
  type CachedProviderUsage,
} from "./cache.ts";
import { declaredWindows, type ProviderAdapter, type ProviderUsage } from "./types.ts";
import { isInactiveProvider } from "./view.ts";

export async function refresh(adapter: ProviderAdapter, force = false) {
  const cache = await readProviderCache(adapter.id);
  if (!force && !shouldFetch(adapter, cache)) return cachedUsage(adapter, cache);

  const result = await withProviderLock(adapter.id, () => fetchAndCache(adapter, force));
  if (result) return result;

  const latest = await readProviderCache(adapter.id);
  return sameAccount(adapter, latest) || superseded(adapter, latest)
    ? cachedUsage(adapter, latest)
    : pendingUsage(adapter);
}

async function fetchAndCache(adapter: ProviderAdapter, force: boolean) {
  const latest = await readProviderCache(adapter.id);
  if (superseded(adapter, latest) || (!force && !shouldFetch(adapter, latest))) return cachedUsage(adapter, latest);
  const previous = sameAccount(adapter, latest) ? latest : {};

  let usage: ProviderUsage;
  try {
    usage = await adapter.load(previous.usage);
  } catch {
    return recordError(adapter, previous, "unavailable");
  }

  if (usage.note === "429") return recordError(adapter, previous, "429");

  if (isInactiveProvider(usage)) {
    const cache = {
      inactive: true,
      usage: { id: adapter.id, label: adapter.label, windows: [], note: "inactive", noteKind: "info" },
      backoffUntil: Date.now() + Math.min(adapter.poll.minFetchIntervalMS, 60_000),
    } satisfies CachedProviderUsage;
    await writeProviderCache(adapter.id, cache).catch(() => undefined);
    return cachedUsage(adapter, cache);
  }

  if (usage.windows.length === 0 && !isInformationalNote(usage)) {
    return recordError(adapter, previous, usage.note || "unavailable");
  }

  const fetchedAt = adapter.account === null ? adapter.absentAt : Date.now();
  const windows =
    "account" in adapter && !adapter.account ? usage.windows : await track(adapter, usage.windows, fetchedAt);
  const cache = {
    ...identity(adapter, usage, latest, fetchedAt),
    usage: cleanUsage({ ...usage, windows }),
    backoffUntil: usage.windows.length === 0 ? Date.now() + adapter.poll.warnBackoffMS : undefined,
  } satisfies CachedProviderUsage;
  await writeProviderCache(adapter.id, cache).catch(() => undefined);
  return cachedUsage(adapter, cache);
}

function identity(adapter: ProviderAdapter, usage: ProviderUsage, latest: CachedProviderUsage, fetchedAt: number) {
  if (usage.note === "account unknown") return { account: latest.account ?? undefined };
  return { fetchedAt, account: adapter.account };
}

function sameAccount(adapter: ProviderAdapter, cache: CachedProviderUsage) {
  return !("account" in adapter) || (adapter.account !== undefined && adapter.account === cache.account);
}

function superseded(adapter: ProviderAdapter, cache: CachedProviderUsage) {
  if (adapter.account !== null || cache.fetchedAt === undefined) return false;
  return cache.fetchedAt > adapter.absentAt || (cache.fetchedAt === adapter.absentAt && cache.account !== undefined);
}

function shouldFetch(adapter: ProviderAdapter, cache: CachedProviderUsage) {
  if (!sameAccount(adapter, cache)) return true;
  const now = Date.now();
  if (cache.backoffUntil && now < cache.backoffUntil) return false;
  if (!cache.fetchedAt) return true;
  return now - cache.fetchedAt >= adapter.poll.minFetchIntervalMS;
}

async function recordError(adapter: ProviderAdapter, previous: CachedProviderUsage, error: string) {
  const now = Date.now();
  const cache = {
    fetchedAt: previous.fetchedAt ?? (adapter.account ? now : undefined),
    failedAt: adapter.account ? now : undefined,
    account: adapter.account,
    usage: previous.usage,
    error,
    backoffUntil: now + (error === "429" ? adapter.poll.rateLimitBackoffMS : adapter.poll.errorBackoffMS),
  } satisfies CachedProviderUsage;

  await writeProviderCache(adapter.id, cache).catch(() => undefined);
  return cachedUsage(adapter, cache);
}

export function cachedUsage(adapter: ProviderAdapter, cache: CachedProviderUsage): ProviderUsage {
  const { id, label, placeholders } = adapter;

  if (cache.inactive) {
    return { id, label, windows: [], note: "inactive", noteKind: "info" };
  }

  if (cache.usage?.windows.length) {
    const cached = { ...cache.usage, windows: declaredWindows(cache.usage, placeholders) };
    const age = cacheAgeMS(cache.fetchedAt) ?? 0;
    if (cache.error) {
      return { ...cached, id, label, placeholders, note: cache.error, noteKind: "error" };
    }
    const note = isCacheStale(cache.fetchedAt, adapter.poll.staleAfterMS) ? `stale ${formatAge(age)}` : undefined;
    return { ...cached, id, label, placeholders, note };
  }

  if (cache.usage && !cache.error && isInformationalNote(cache.usage)) {
    return { ...cache.usage, id, label, placeholders };
  }

  if (cache.error) {
    return { id, label, placeholders, windows: [], note: cache.error, noteKind: "error" };
  }

  return pendingUsage(adapter);
}

export function pendingUsage(adapter: ProviderAdapter): ProviderUsage {
  return { id: adapter.id, label: adapter.label, placeholders: adapter.placeholders, windows: [] };
}

function cleanUsage(usage: ProviderUsage): ProviderUsage {
  return {
    id: usage.id,
    label: usage.label,
    windows: usage.windows,
    codex: usage.codex,
    resets: usage.resets,
    note: usage.note,
    noteKind: usage.noteKind,
  };
}

function formatAge(ms: number) {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder === 0 ? `${hours}h` : `${hours}h ${remainder}m`;
}

function isInformationalNote(usage: ProviderUsage) {
  return usage.noteKind === "info" || usage.noteKind === "warn";
}
