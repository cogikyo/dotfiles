import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Option, Schema } from "effect";
import { withExclusiveLock, writeJSON } from "./cache.ts";
import { Free, FreeOutcome, Time } from "./rpc.ts";
import { HOUR_MS } from "./types.ts";

export const deepseek = "opencode/deepseek-v4.1-flash-free";
const pinned = new Set([deepseek, "opencode-go/subq-savant-1.4-free"]);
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

const key = ({ providerID, modelID }: Route) => `${providerID}/${modelID}`;
const tracked = ({ providerID, modelID }: Route) =>
  providerID === "opencode" || (providerID === "opencode-go" && modelID.endsWith("-free"));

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

export function freeBlock(free: Free | undefined) {
  if (!free) return "Free history is unavailable";
  const reset = free[deepseek]?.resetAt;
  if (reset !== undefined) return `observed cooldown until ${new Date(reset).toISOString()}`;
}

function merge(history: History, outcome: FreeOutcome) {
  const id = key(outcome);
  const previous = history[id];
  if (outcome.resetAt === undefined) {
    if (!pinned.has(id) && !previous?.resetAt) return false;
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
  else if (!pinned.has(id) && !(await readFree())?.[id]?.resetAt) return false;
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
