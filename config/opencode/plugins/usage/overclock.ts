import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { cacheDir, readProviderCache, writeJSON } from "./cache.ts";
import { usageProviderList } from "./providers.ts";
import { expiryMS, type HeldReset, type Resets, type UsageWindow } from "./types.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;

type Usage = { windows: readonly UsageWindow[]; resets?: Resets };

const Override = Schema.Struct({ on: Schema.Boolean, until: Schema.String });
export type Override = typeof Override.Type;
export type Overrides = Record<string, Override>;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Override));

export type Overclock = { on: boolean; auto?: HeldReset; until?: string };

export const targets = usageProviderList.filter((provider) => !provider.host).map(({ id }) => id);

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

export function flip(state: Overclock, windows: readonly UsageWindow[], now: number): Override | undefined {
  const on = !state.on;
  if (on === (state.auto !== undefined)) return undefined;
  return { on, until: new Date(end(windows, now) ?? now + WEEK_MS).toISOString() };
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

export async function toggle(providerID: string, usage: Usage | undefined, now = Date.now()) {
  if (!targets.includes(providerID)) throw new Error(`usage: no overclock for ${providerID}`);
  const current = await readOverride(providerID, now);
  const next = flip(overclock(usage?.resets, current, now), usage?.windows ?? [], now);
  if (next) await writeJSON(file(providerID), next);
  else await fs.rm(file(providerID), { force: true });
}
