import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { Effect, Schema } from "effect";

const Kept = Schema.Struct({
  since: Schema.Number,
  account: Schema.String,
  model: Schema.String,
  agent: Schema.String,
  head: Schema.String,
  toolset: Schema.String,
  prompt: Schema.NullOr(Schema.String),
  tools: Schema.String,
  rules: Schema.NullOr(Schema.String),
});
const Clock = Schema.Struct({ since: Schema.Number, started: Schema.Number, until: Schema.Number });
const isKept = Schema.is(Kept);
const isClock = Schema.is(Clock);

export type Kept = typeof Kept.Type;

export type Held = Kept & typeof Clock.Type;

export type Store = { held: Map<string, Held>; save: (sessionID: string, held: Held) => void };

const text = (sessionID: string) => `held/${sessionID}`;
const clocks = "warm/";
const clock = (sessionID: string) => clocks + sessionID;
const namespace = `plugin:${Buffer.from("anthropic", "utf16le").swap16().toString("hex")}:`;

export function expiry(db: Database, sessionID: string) {
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?")
    .get(namespace + clock(sessionID));
  const saved: unknown = row && JSON.parse(row.value);
  return isClock(saved) ? saved.until : undefined;
}

export function keeping(storage: Plugin.Context["storage"], log: (effect: Effect.Effect<void>) => void) {
  const held: Store["held"] = new Map();
  const warn = (stage: string, sessionID: string) => (error: unknown) =>
    log(Effect.logWarning("anthropic: held text storage failed", { stage, sessionID, error: String(error) }));

  const sweep = async (now: number, after?: string): Promise<void> => {
    const { entries, next } = await storage.scan({ prefix: clocks, after, limit: 1000 });
    const stale = entries.filter(({ value }) => !isClock(value) || value.until <= now);
    await Promise.all(
      stale.map(async ({ key }) => {
        await storage.remove(text(key.slice(clocks.length)));
        await storage.remove(key);
      }),
    );
    if (next) await sweep(now, next);
  };

  const write = async (sessionID: string, { started, until, ...kept }: Held) => {
    await storage.set(clock(sessionID), { since: kept.since, started, until });
    if (kept.since !== started) return;
    await storage.set(text(sessionID), kept);
    await sweep(started);
  };

  const read = async (sessionID: string, now: number) => {
    const saved: unknown = await storage.get(clock(sessionID));
    if (!isClock(saved) || saved.until <= now) return;
    const kept: unknown = await storage.get(text(sessionID));
    if (!isKept(kept) || kept.since !== saved.since) return;
    if ((held.get(sessionID)?.started ?? 0) < saved.started) held.set(sessionID, { ...kept, ...saved });
  };

  return {
    held,
    save: (sessionID: string, next: Held) => void write(sessionID, next).catch(warn("save", sessionID)),
    load: async (sessionID: string, now = Date.now()) => {
      if ((held.get(sessionID)?.until ?? 0) > now) return;
      await read(sessionID, now).catch(warn("load", sessionID));
    },
  };
}
