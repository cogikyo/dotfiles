import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { cacheDir, readProviderCache, writeJSON } from "./cache.ts";
import { usageProviderList } from "./providers.ts";
import { expiryMS, type HeldReset, type Resets, type UsageWindow } from "./types.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;

const Override = Schema.Struct({ on: Schema.Boolean, until: Schema.String });
export type Override = typeof Override.Type;
export type Overrides = Record<string, Override>;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Override)));

export type Overclock = { on: boolean; auto?: HeldReset; until?: string };

export const targets = usageProviderList.filter((provider) => !provider.host).map(({ id }) => id);

const accounts: readonly string[] = Object.values(claudeAccounts).map(({ id }) => id);

export function overclock(resets: Resets | undefined, override: Override | undefined, now: number): Overclock {
  const auto = resets?.held.find((reset) => expiryMS(reset) > now && expiryMS(reset) <= now + WEEK_MS);
  if (override && Date.parse(override.until) > now) return { on: override.on, auto, until: override.until };
  return { on: auto !== undefined, auto };
}

export function flip(state: Overclock, windows: readonly UsageWindow[], now: number): Override | undefined {
  const on = !state.on;
  if (on === (state.auto !== undefined)) return undefined;
  const weekly = Date.parse(windows.find((window) => window.label === "W")?.resetAt ?? "");
  return { on, until: new Date(weekly > now ? weekly : now + WEEK_MS).toISOString() };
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

function file() {
  return path.join(cacheDir(), "overclock.json");
}

export async function readOverrides(now = Date.now()): Promise<Overrides> {
  const text = await fs.readFile(file(), "utf8").catch(() => undefined);
  const decoded = text === undefined ? Option.none() : decode(text);
  if (Option.isNone(decoded)) return {};
  return Object.fromEntries(
    Object.entries(decoded.value).filter(([id, { until }]) => targets.includes(id) && Date.parse(until) > now),
  );
}

export async function readOverclocked(now = Date.now()) {
  const overrides = await readOverrides(now);
  const states = await Promise.all(
    targets.map(async (id) => ({
      id,
      on: overclock((await readProviderCache(id)).usage?.resets, overrides[id], now).on,
    })),
  );
  return states.filter((state) => state.on).map(({ id }) => id);
}

export async function toggle(providerID: string, now = Date.now()) {
  if (!targets.includes(providerID)) throw new Error(`usage: no overclock for ${providerID}`);
  const { usage } = await readProviderCache(providerID);
  const { [providerID]: current, ...rest } = await readOverrides(now);
  const next = flip(overclock(usage?.resets, current, now), usage?.windows ?? [], now);
  await writeJSON(file(), next ? { ...rest, [providerID]: next } : rest);
}
