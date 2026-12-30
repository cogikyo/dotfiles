import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Option, Schema } from "effect";
import { Usage } from "./rpc.ts";
import { num, record, str, type NoteKind, type ProviderUsage, type Resets, type UsageWindow } from "./types.ts";

export type CachedProviderUsage = {
  fetchedAt?: number;
  failedAt?: number;
  account?: string | null;
  backoffUntil?: number;
  inactive?: boolean;
  usage?: ProviderUsage;
  error?: string;
};

export type ProviderCacheIssue = "missing" | "unreadable" | "malformed" | "error" | "stale" | "unknown" | "inactive";

export type CachedUsageWindow = UsageWindow & {
  postReset: boolean;
};

export type ProviderCacheView = {
  fetchedAt?: number;
  failedAt?: number;
  error?: string;
  ageMS?: number;
  account?: string | null;
  codex?: ProviderUsage["codex"];
  windows: CachedUsageWindow[];
  resets?: Resets;
  issue?: ProviderCacheIssue;
};

class Malformed extends Error {}

const MAX_CACHE_WINDOWS = 12;
const MAX_FUTURE_SKEW_MS = 5_000;
const WINDOW_LABEL = /^[A-Za-z0-9_-]{1,8}$/;
const NOTE_KINDS = new Set<unknown>(["info", "warn", "error"]);

function isNoteKind(value: unknown): value is NoteKind {
  return NOTE_KINDS.has(value);
}

const Cache = Schema.Struct({
  fetchedAt: Schema.optional(Schema.Finite),
  failedAt: Schema.optional(Schema.Finite),
  account: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  backoffUntil: Schema.optional(Schema.Finite),
  inactive: Schema.optional(Schema.Boolean),
  usage: Schema.optional(
    Usage.mapFields((fields) => ({
      ...fields,
      codex: Schema.optional(
        Schema.Struct({
          balance: Schema.optional(Schema.Finite),
          spent: Schema.optional(Schema.Finite),
          credits: Schema.optional(Schema.Literals(["unlimited", "available", "none"])),
          seatBlocked: Schema.optional(Schema.Boolean),
          sampledAt: Schema.optional(Schema.Finite),
          blocked: Schema.optional(Schema.Boolean),
          extra: fields.windows,
        }),
      ),
      note: Schema.optional(Schema.Unknown),
      noteKind: Schema.optional(Schema.Unknown),
    })),
  ),
  error: Schema.optional(Schema.String),
});
const decodeCache = Schema.decodeUnknownOption(Cache);

async function readCache(providerID: string): Promise<CachedProviderUsage | undefined> {
  let text: string;
  try {
    text = await fs.readFile(cachePath(providerID), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const decoded = decodeCache(JSON.parse(text));
  if (Option.isNone(decoded)) throw new Malformed();
  const { usage, ...cache } = decoded.value;
  if (!usage) return cache;
  const { note, noteKind } = usage;
  return { ...cache, usage: { ...usage, note: str(note), noteKind: isNoteKind(noteKind) ? noteKind : undefined } };
}

export async function inspectProviderCache(
  providerID: string,
  staleAfterMS: number,
  now = Date.now(),
): Promise<ProviderCacheView> {
  let cache: CachedProviderUsage | undefined;
  try {
    cache = await readCache(providerID);
  } catch (error) {
    return unknownCache(error instanceof SyntaxError || error instanceof Malformed ? "malformed" : "unreadable");
  }
  if (!cache) return unknownCache("missing");
  if (cache.inactive) return unknownCache("inactive");

  const { fetchedAt, error, account } = cache;
  if (fetchedAt !== undefined && (fetchedAt < 0 || fetchedAt > now + MAX_FUTURE_SKEW_MS)) {
    return unknownCache("malformed");
  }
  if (error === "") return unknownCache("malformed");

  const { windows: raw = [], codex, resets } = cache.usage ?? {};
  const windows = inspectWindows(raw, fetchedAt, now);
  if (!windows) return unknownCache("malformed");

  const view = {
    fetchedAt,
    failedAt: cache.failedAt,
    error,
    ageMS: cacheAgeMS(fetchedAt, now),
    account,
    codex,
    windows,
    resets,
  } satisfies ProviderCacheView;
  const issue = cacheIssue(view, error, staleAfterMS, now);
  return issue ? { ...view, issue } : view;
}

export function cacheAgeMS(fetchedAt: number | undefined, now = Date.now()) {
  if (fetchedAt === undefined) return undefined;
  return Math.max(0, now - fetchedAt);
}

export function isCacheStale(fetchedAt: number | undefined, staleAfterMS: number, now = Date.now()) {
  const age = cacheAgeMS(fetchedAt, now);
  return age !== undefined && age > staleAfterMS;
}

function cacheIssue(
  view: ProviderCacheView,
  error: string | undefined,
  staleAfterMS: number,
  now: number,
): ProviderCacheIssue | undefined {
  const unknown = !view.fetchedAt || !view.windows.length;
  const stale = isCacheStale(view.fetchedAt, staleAfterMS, now);
  if (error && (error !== "timeout" || unknown || stale)) return "error";
  if (unknown) return "unknown";
  return stale ? "stale" : undefined;
}

function inspectWindows(windows: UsageWindow[], fetchedAt: number | undefined, now: number) {
  if (windows.length > MAX_CACHE_WINDOWS) return undefined;
  const inspected = windows.map((window) => inspectWindow(window, fetchedAt, now));
  if (inspected.includes(undefined)) return undefined;
  return inspected.filter((window) => window !== undefined);
}

function inspectWindow(window: UsageWindow, fetchedAt: number | undefined, now: number): CachedUsageWindow | undefined {
  const { label, usedPercent, units } = window;
  if (!WINDOW_LABEL.test(label)) return undefined;
  if (usedPercent !== undefined && (usedPercent < 0 || usedPercent > 100)) return undefined;

  if (window.resetAt === undefined) return { label, usedPercent, period: window.period, units, postReset: false };
  const resetMS = Date.parse(window.resetAt);
  if (!Number.isFinite(resetMS)) return undefined;
  const postReset = resetMS <= now && (fetchedAt === undefined || fetchedAt <= resetMS);
  return {
    label,
    usedPercent,
    resetAt: new Date(resetMS).toISOString(),
    period: window.period,
    units,
    projection: window.projection,
    postReset,
  };
}

function unknownCache(issue: ProviderCacheIssue): ProviderCacheView {
  return { windows: [], issue };
}

export async function readProviderCache(providerID: string): Promise<CachedProviderUsage> {
  return (await readCache(providerID).catch(() => undefined)) ?? {};
}

export async function writeProviderCache(providerID: string, cache: CachedProviderUsage) {
  await writeJSON(cachePath(providerID), cache);
}

export async function writeJSON(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function cacheDir() {
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  const root = xdg ? path.resolve(xdg) : path.join(os.homedir(), ".cache");
  return path.join(root, "opencode", "usage-sidebar");
}

function cachePath(providerID: string) {
  return path.join(cacheDir(), `${providerID}.json`);
}

const LOCK_RETRY_MS = 15;
const LOCK_WAIT_MS = 500;

export async function withProviderLock<T>(providerID: string, run: () => Promise<T>) {
  const release = await acquireLock(providerID);
  if (!release) return undefined;

  try {
    return await run();
  } finally {
    await release();
  }
}

async function waitForLock(name: string, deadline: number): Promise<() => Promise<void>> {
  const release = await acquireLock(name);
  if (release) return release;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`usage: lock busy (${name})`);
  await new Promise((resolve) => setTimeout(resolve, Math.min(LOCK_RETRY_MS, remaining)));
  return waitForLock(name, deadline);
}

export async function withExclusiveLock<T>(name: string, run: () => Promise<T>, waitMS = LOCK_WAIT_MS): Promise<T> {
  const release = await waitForLock(name, Date.now() + waitMS);
  try {
    return await run();
  } finally {
    await release();
  }
}

async function acquireLock(providerID: string) {
  const file = lockPath(providerID);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });

  const release = await createLock(file);
  if (release) return release;

  const stale = await staleLock(file);
  if (!stale) return undefined;
  await removeLock(file, stale.token);
  return createLock(file);
}

async function createLock(file: string) {
  const token = crypto.randomUUID();
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, token }), "utf8");
    await handle.close();

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await removeLock(file, token);
    };
  } catch {
    await handle?.close().catch(() => undefined);
    return undefined;
  }
}

const LOCK_STALE_MS = 10 * 60_000;

type LockHolder = { pid?: number; token?: string };

async function staleLock(file: string) {
  const lock = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]).catch(() => undefined);
  if (!lock) return undefined;
  const [text, stat] = lock;
  const holder = parseLock(text);
  const dead = holder.pid !== undefined && !isAlive(holder.pid);
  return dead || Date.now() - stat.mtimeMs > LOCK_STALE_MS ? holder : undefined;
}

async function removeLock(file: string, token: string | undefined) {
  const text = await fs.readFile(file, "utf8").catch(() => undefined);
  if (text === undefined || parseLock(text).token !== token) return;
  await fs.rm(file, { force: true }).catch(() => undefined);
}

function parseLock(text: string): LockHolder {
  try {
    const json = record(JSON.parse(text));
    return { pid: num(json?.pid), token: str(json?.token) };
  } catch {
    return {};
  }
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function lockPath(providerID: string) {
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  const dir = xdg
    ? path.join(path.resolve(xdg), "opencode")
    : path.join("/tmp", `opencode-${process.getuid?.() ?? os.userInfo().uid}`);
  return path.join(dir, `usage-sidebar-${providerID}.lock`);
}
