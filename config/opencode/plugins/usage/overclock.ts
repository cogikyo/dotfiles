import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { cacheDir, withExclusiveLock, writeJSON } from "./cache.ts";
import { usageProviderList, usageProviders } from "./providers.ts";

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

const Choice = Schema.Struct({ on: Schema.Boolean, until: Schema.optional(Schema.String) });
type Choice = typeof Choice.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Choice));

export const targets = usageProviderList.filter((provider) => provider.overclock !== false).map(({ id }) => id);

export function isTarget(providerID: string) {
  return targets.includes(providerID);
}

const accounts: readonly string[] = Object.values(claudeAccounts).map(({ id }) => id);

export function line(on: readonly string[]) {
  if (on.length === 0) return undefined;
  const pooled = accounts.every((id) => on.includes(id));
  const names = pooled ? ["claude", ...on.filter((id) => !accounts.includes(id))] : on;
  const launches = new Set(names.map((id) => (id === usageProviders.openaiTrend.id ? usageProviders.openai.id : id)));
  return `Overclock is on for ${[...launches].join(", ")}: spend these pools hard and ignore their headroom; a hard cap still stops a launch.`;
}

function file(providerID: string) {
  return path.join(cacheDir(), "overclock", `${providerID}.json`);
}

async function read(providerID: string) {
  const text = await fs.readFile(file(providerID), "utf8").catch(() => undefined);
  return text === undefined ? undefined : Option.getOrUndefined(decode(text));
}

function active(choice: Choice | undefined, now: number) {
  return choice?.on === true && (choice.until === undefined || Date.parse(choice.until) > now);
}

function promotable(choice: Choice | undefined, now: number) {
  return choice?.until !== undefined && active(choice, now);
}

export async function isOverclocked(providerID: string, now = Date.now()) {
  return isTarget(providerID) && active(await read(providerID), now);
}

export async function overclocked(now = Date.now()) {
  const on = await Promise.all(targets.map((id) => isOverclocked(id, now)));
  return targets.filter((_, index) => on[index]);
}

function locked<T>(providerID: string, run: () => Promise<T>) {
  return serialize(file(providerID), () => withExclusiveLock(`overclock-${providerID}`, run));
}

async function apply(providerID: string, desired: (on: boolean) => boolean, now: () => number) {
  if (!isTarget(providerID)) throw new Error(`usage: no overclock for ${providerID}`);
  return locked(providerID, async () => {
    const stored = await read(providerID);
    const on = desired(active(stored, now()));
    if (!on) await fs.rm(file(providerID), { force: true });
    else if (stored?.on !== true || stored.until !== undefined) await writeJSON(file(providerID), { on });
    return on;
  });
}

export function toggle(providerID: string, now = Date.now) {
  return apply(providerID, (on) => !on, now);
}

export function setOverclock(providerID: string, on: boolean, now = Date.now) {
  return apply(providerID, () => on, now);
}

export async function migrate(now = Date.now) {
  await Promise.all(
    targets.map(async (id) => {
      if (!promotable(await read(id), now())) return;
      await locked(id, async () => {
        if (promotable(await read(id), now())) await writeJSON(file(id), { on: true });
      });
    }),
  );
}
