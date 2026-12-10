import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { cacheDir, readProviderCache, withExclusiveLock, writeJSON } from "./cache.ts";
import { usageProviderList } from "./providers.ts";
import { expiryMS, type HeldReset, type Resets, type UsageWindow } from "./types.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;

type Usage = { windows: readonly UsageWindow[]; resets?: Resets };
type UsageInput = Usage | undefined | (() => Promise<Usage | undefined>);
type ClockNow = number | (() => number);

const QUEUES = Symbol.for("opencode.usage.overclock.queues");

function queues(): Map<string, Promise<unknown>> {
  const host: typeof globalThis & { [QUEUES]?: Map<string, Promise<unknown>> } = globalThis;
  return (host[QUEUES] ??= new Map());
}

function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
  const map = queues();
  const task = (map.get(key) ?? Promise.resolve()).then(run, run);
  const tail = task.catch(() => undefined);
  map.set(key, tail);
  void tail.finally(() => {
    if (map.get(key) === tail) map.delete(key);
  });
  return task;
}

const Override = Schema.Struct({ on: Schema.Boolean, until: Schema.String });
export type Override = typeof Override.Type;
export type Overrides = Record<string, Override>;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Override));

export type Overclock = { on: boolean; auto?: HeldReset; until?: string };

export const targets = usageProviderList.filter((provider) => provider.overclock !== false).map(({ id }) => id);

export function isTarget(providerID: string) {
  return targets.includes(providerID);
}

const accounts: readonly string[] = Object.values(claudeAccounts).map(({ id }) => id);

export function overclock(resets: Resets | undefined, override: Override | undefined, now: number): Overclock {
  const auto = resets?.held.find((reset) => expiryMS(reset) > now && expiryMS(reset) <= now + WEEK_MS);
  if (override && Date.parse(override.until) > now) return { on: override.on, auto, until: override.until };
  return { on: auto !== undefined, auto };
}

export function end(windows: readonly UsageWindow[], now: number) {
  if (windows.length === 0) return undefined;
  const reset = windows.find((window) => window.label === "W")?.resetAt;
  if (reset === undefined) return now + WEEK_MS;
  const ms = Date.parse(reset);
  return ms > now ? ms : undefined;
}

export function plan(
  state: Overclock,
  on: boolean,
  windows: readonly UsageWindow[],
  now: number,
): Override | undefined {
  if (on === (state.auto !== undefined)) return undefined;
  if (state.on === on && state.until && Date.parse(state.until) > now) return { on, until: state.until };
  return { on, until: new Date(end(windows, now) ?? now + WEEK_MS).toISOString() };
}

export function flip(state: Overclock, windows: readonly UsageWindow[], now: number): Override | undefined {
  return plan(state, !state.on, windows, now);
}

export function describe(state: Overclock) {
  const on = state.on ? "on" : "off";
  if (state.until) return `${on} (manual until ${state.until})`;
  if (state.auto) return `on (auto: ${state.auto.kind} reset expires ${state.auto.expiresAt})`;
  return on;
}

export function line(on: readonly string[]) {
  if (on.length === 0) return undefined;
  const pooled = accounts.every((id) => on.includes(id));
  const names = pooled ? ["claude", ...on.filter((id) => !accounts.includes(id))] : on;
  return `Overclock is on for ${names.join(", ")}: spend these pools hard and ignore their headroom; a hard cap still stops a launch.`;
}

function file(providerID: string) {
  return path.join(cacheDir(), "overclock", `${providerID}.json`);
}

async function readOverride(providerID: string, now: number) {
  const text = await fs.readFile(file(providerID), "utf8").catch(() => undefined);
  const decoded = text === undefined ? Option.none() : decode(text);
  return Option.isSome(decoded) && Date.parse(decoded.value.until) > now ? decoded.value : undefined;
}

export async function readOverrides(now = Date.now()): Promise<Overrides> {
  const read = await Promise.all(targets.map(async (id) => ({ id, override: await readOverride(id, now) })));
  return Object.fromEntries(read.flatMap(({ id, override }) => (override ? [[id, override] as const] : [])));
}

export type Clock = { id: string; resets?: Resets; override?: Override };

export async function readClocks(now = Date.now()): Promise<Clock[]> {
  const overrides = await readOverrides(now);
  return Promise.all(
    targets.map(async (id) => ({ id, resets: (await readProviderCache(id)).usage?.resets, override: overrides[id] })),
  );
}

export function overclocked(clocks: readonly Clock[], now: number) {
  return clocks.filter(({ resets, override }) => overclock(resets, override, now).on).map(({ id }) => id);
}

async function apply(providerID: string, usage: UsageInput, desired: (state: Overclock) => boolean, now: ClockNow) {
  if (!isTarget(providerID)) throw new Error(`usage: no overclock for ${providerID}`);
  return serialize(file(providerID), async () => {
    const resolved = typeof usage === "function" ? await usage() : usage;
    return withExclusiveLock(`overclock-${providerID}`, async () => {
      const at = typeof now === "function" ? now() : now;
      const current = await readOverride(providerID, at);
      const state = overclock(resolved?.resets, current, at);
      const next = plan(state, desired(state), resolved?.windows ?? [], at);
      if (next) {
        if (current?.on !== next.on || current.until !== next.until) await writeJSON(file(providerID), next);
      } else {
        await fs.rm(file(providerID), { force: true });
      }
      return overclock(resolved?.resets, next, at);
    });
  });
}

export async function toggle(providerID: string, usage: UsageInput, now: ClockNow = Date.now) {
  await apply(providerID, usage, (state) => !state.on, now);
}

export async function setOverclock(providerID: string, on: boolean, usage: UsageInput, now: ClockNow = Date.now) {
  return apply(providerID, usage, () => on, now);
}
