import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { withExclusiveLock, writeJSON } from "./cache.ts";
import { ACTIVITY_BINS, type Activity, Free, FreeOutcome, Time } from "./rpc.ts";
import { HOUR_MS } from "./types.ts";

export const deepseek = "opencode/deepseek-v4.1-flash-free";
export const subq = "opencode-go/subq-savant-1.4-free";
export const freeRoutes: ReadonlySet<string> = new Set([deepseek, subq]);
const root = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "opencode");
const file = path.join(root, "usage-free.json");
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Free));
const legacy = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      FreeOutcome.mapFields(({ providerID, modelID }) => ({ providerID, modelID, resetAt: Time })),
    ),
  ),
);
const refusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ type: Schema.Literals(["FreeLimitGoActiveError", "FreeUsageLimitError"]) }),
    }),
  ),
);
const valid = Schema.is(Time);

type Route = Pick<FreeOutcome, "providerID" | "modelID">;
type History = Record<string, FreeOutcome>;
type Observations = { steps: Map<string, Route & { messageID: string }>; pending: History };
const observations = Symbol.for("opencode.usage.free");
const host: typeof globalThis & { [observations]?: Observations } = globalThis;
const { steps, pending }: Observations = (host[observations] ??= { steps: new Map(), pending: {} });

const gateways = ["opencode", "opencode-go"];
const key = ({ providerID, modelID }: Route) => `${providerID}/${modelID}`;
const tracked = ({ providerID }: Route) => gateways.includes(providerID);

function fresh(history: Free, now: number) {
  return Object.fromEntries(
    Object.entries(history).filter(([id, outcome]) => {
      if (
        id !== key(outcome) ||
        outcome.at > now + 5000 ||
        (outcome.resetAt !== undefined && outcome.resetAt <= outcome.at)
      )
        throw new Error("usage: invalid free history");
      if (!tracked(outcome)) return false;
      return outcome.resetAt === undefined ? now - outcome.at < 12 * HOUR_MS : outcome.resetAt > now;
    }),
  );
}

async function optional(name: string) {
  try {
    return await fs.readFile(name, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function seedFree(channel: string) {
  if ((await optional(file)) !== undefined) return;
  await withExclusiveLock("free", async () => {
    if ((await optional(file)) !== undefined) return;
    const text = await optional(path.join(root, channel, "tui", "plugin.usage.limits.json"));
    const now = Date.now();
    const history: History = {};
    for (const [id, limit] of Object.entries(legacy(text ?? "{}"))) {
      if (limit.resetAt > now) history[id] = { ...limit, at: now };
    }
    await writeJSON(file, fresh(history, now));
  });
}

export async function readFree(now = Date.now()) {
  try {
    const history = fresh(decode(await fs.readFile(file, "utf8")), now);
    for (const outcome of Object.values(pending)) {
      if (outcome.resetAt && outcome.resetAt > now) merge(history, outcome);
      else delete pending[key(outcome)];
    }
    return history;
  } catch {
    return undefined;
  }
}

export function freeBlock(free: Free | undefined, route: string) {
  if (!free) return "Free history is unavailable";
  const reset = free[route]?.resetAt;
  if (reset !== undefined) return `observed cooldown until ${new Date(reset).toISOString()}`;
}

function merge(history: History, outcome: FreeOutcome) {
  const id = key(outcome);
  const previous = history[id];
  if (outcome.resetAt === undefined) {
    if (!freeRoutes.has(id) && !previous?.resetAt) return false;
    if (previous && previous.at >= outcome.at) return false;
  } else if (previous?.resetAt !== undefined) {
    if (previous.at >= outcome.at && previous.resetAt >= outcome.resetAt) return false;
    outcome = {
      ...outcome,
      at: Math.max(previous.at, outcome.at),
      resetAt: Math.max(previous.resetAt, outcome.resetAt),
    };
  } else if (previous && previous.at > outcome.at) return false;
  history[id] = outcome;
  return true;
}

async function save(outcome: FreeOutcome) {
  const id = key(outcome);
  if (outcome.resetAt) merge(pending, outcome);
  else if (!freeRoutes.has(id) && !(await readFree())?.[id]?.resetAt) return false;
  return withExclusiveLock("free", async () => {
    const staged = pending[id];
    const history = await readFree();
    if (!history) throw new Error("usage: cannot read free history");
    if (!merge(history, outcome) && !staged) return false;
    await writeJSON(file, history);
    if (pending[id] === staged) delete pending[id];
    return true;
  });
}

const events = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
] as const;

type StepEvent = Extract<OpenCodeEvent, { type: (typeof events)[number] }>;

function observe(event: StepEvent): FreeOutcome | undefined {
  const { sessionID, assistantMessageID } = event.data;
  if (event.type === "session.step.started") {
    const { providerID, id: modelID } = event.data.model;
    if (tracked({ providerID, modelID })) steps.set(sessionID, { providerID, modelID, messageID: assistantMessageID });
    else steps.delete(sessionID);
    return;
  }
  const step = steps.get(sessionID);
  if (step?.messageID !== assistantMessageID) return;
  steps.delete(sessionID);
  const { providerID, modelID } = step;
  const at = event.created;
  if (event.type === "session.step.ended") {
    if (["stop", "tool-calls", "length"].includes(event.data.finish)) return { providerID, modelID, at };
    return;
  }
  const { error } = event.data;
  const wait = error.retryAfterMs ?? 0;
  if (wait <= 0 || !valid(at + wait)) return;
  if (error.type !== "provider.free-limit" && Option.isNone(refusal(error.response?.body))) return;
  return { providerID, modelID, at, resetAt: at + wait };
}

export async function watchFree(
  ctx: Plugin.Context,
  signal: AbortSignal,
  changed: () => Promise<void>,
  fail: (error: unknown) => void,
) {
  for await (const event of ctx.event.subscribe({ types: events, signal })) {
    const { location } = event;
    if (location?.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID) continue;
    const outcome = observe(event);
    if (!outcome) continue;
    try {
      if (await save(outcome)) await changed();
    } catch (error) {
      fail(error);
    }
  }
}

const tokens = (field: string) => `max(0, coalesce(json_extract(m.data, '$.tokens.${field}'), 0))`;
const tally = `
  SELECT provider, model, bin, sum(tokens) AS tokens, max(unreported) AS unreported FROM (
    SELECT json_extract(m.data, '$.model.providerID') AS provider, json_extract(m.data, '$.model.id') AS model,
      (m.time_created - ?1) / ${HOUR_MS} AS bin,
      ${tokens("input")} + ${tokens("output")} + ${tokens("reasoning")} AS tokens,
      json_type(m.data, '$.tokens') IS NULL AND json_type(m.data, '$.error') IS NULL AS unreported
    FROM session_message m JOIN session_v2 s ON s.id = m.session_id
    WHERE m.time_created >= ?1 AND m.time_created < ?2 AND m.type = 'assistant'
      AND json_type(m.data, '$.time.completed') IS NOT NULL
      AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
  )
  WHERE provider IN (${gateways.map((id) => `'${id}'`).join(", ")}) AND typeof(model) = 'text'
  GROUP BY provider, model, bin`;

type Tally = { provider: string; model: string; bin: number; tokens: number; unreported: number };

export function activity(store: string, now = Date.now()): Activity {
  const routes: Record<string, (number | null)[]> = {};
  opened(store, (db) => {
    for (const row of db.query<Tally, [number, number]>(tally).iterate(now - ACTIVITY_BINS * HOUR_MS, now)) {
      const bins = (routes[key({ providerID: row.provider, modelID: row.model })] ??= Array(ACTIVITY_BINS).fill(0));
      bins[row.bin] = row.unreported ? null : Math.round(row.tokens);
    }
  });
  return { at: now, routes };
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(activity(process.argv[2])));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
