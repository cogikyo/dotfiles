import { isDeepStrictEqual } from "node:util";
import type { OpenCodeEvent, SessionExecutionFailed } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext, SessionRetry } from "@opencode/plugin/promise/session";
import { Fiber, Schema } from "effect";
import { all, limited, quotaDelay } from "../anthropic/pool.ts";
import { alternatives, format, nextChild, policy, restrict, type Ref } from "../lanes/pick.ts";
import { opened } from "../mail/store.ts";
import { interrupted } from "../openai/pool.ts";
import { assign } from "./choices.ts";
import { recordRecovery } from "./defaults.ts";
import { content } from "./query.ts";
import { leads } from "./roles.ts";
import { limit } from "./rpc.ts";
import { tag } from "./tags.ts";
import type { timers } from "./wait.ts";
import { build } from "./wake.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Failure = Pick<SessionRetry["error"], "type" | "message" | "status" | "retryAfterMs">;
type Turn = { input?: string; tried: Set<string>; primary?: Ref; attempt?: number };
type Blocked = { input: string; busy: number; model: Ref; reset: number; error: Failure };
type Message = { id?: string; role: string; metadata?: unknown; content: readonly unknown[] };

declare global {
  var sessionCooldowns: Map<string, { at: number; until: number }> | undefined;
}

const cooldown = 10 * 60_000;
const cooldowns = (globalThis.sessionCooldowns ??= new Map());
const metered = new Set<string>(["openai", ...all.map(({ id }) => id)]);
const key = ({ providerID, id }: Ref) => format({ providerID, id });

export function cooling(model: Ref, chosenAt: number) {
  const held = cooldowns.get(key(model));
  return held !== undefined && held.at > chosenAt && held.until > Date.now();
}

export const terminal = [
  "session.execution.failed",
  "session.execution.succeeded",
  "session.execution.interrupted",
] as const;

function confirmed(sessionID: string, model: Ref, error: Failure) {
  if (!limit(error)) return false;
  if (
    /token refresh|authentication|credentials|refusal|overload|at capacity|service unavailable|cancell?ed/iu.test(
      error.message,
    )
  )
    return false;
  if (model.providerID === "agy")
    return error.message.startsWith(`agy agent gave up on ${model.id}: ⚠ RESOURCE_EXHAUSTED (code 429):`);
  if (error.type !== "provider.rate-limit" && error.type !== "provider.quota") return true;
  if (error.status === 401 || error.status === 403) return false;
  if (error.type === "provider.quota") return true;
  if (all.some(({ id }) => id === model.providerID)) return limited(sessionID);
  return (error.retryAfterMs ?? 0) > quotaDelay;
}

function eligible(session: Session) {
  const marked = tag(session.title);
  return (
    !session.id.startsWith("ses_aut_") &&
    !session.revert &&
    session.time.archived === undefined &&
    session.metadata?.closed === undefined &&
    session.metadata?.park === undefined &&
    !marked?.state &&
    !marked?.flags.includes("refusals")
  );
}

function current(session: Session, model: Ref, agent = "collab") {
  const selected = session.model;
  if (session.parentID ? agent === "collab" || !selected || session.time.busy === undefined : agent !== "collab")
    return false;
  if ((session.agent ?? "collab") !== agent) return false;
  return (
    eligible(session) &&
    session.metadata?.pinned !== true &&
    (!selected ||
      (selected.id === model.id &&
        selected.providerID === model.providerID &&
        (selected.variant ?? "default") === (model.variant ?? "default")))
  );
}

const lineage = `
  WITH RECURSIVE lineage(id, fork, parent, title) AS (
    SELECT id, fork_session_id, parent_id, title FROM session_v2 WHERE id = ?1
    UNION SELECT s.id, s.fork_session_id, s.parent_id, s.title FROM session_v2 s JOIN lineage ON s.id IN (lineage.fork, lineage.parent)
  ), hidden AS (SELECT 1 FROM lineage WHERE title GLOB '[[]*REFUSALS*] *')`;

const safety = `${lineage}, input AS (
    SELECT id, seq, data, type FROM session_message
    WHERE session_id = ?1 AND type IN ('user', 'synthetic', 'idle') AND (?2 IS NULL OR seq < ?2)
    ORDER BY seq DESC LIMIT 1
  )
  SELECT input.id, EXISTS (
    SELECT 1 FROM session_message m
    WHERE m.session_id = ?1 AND m.seq > input.seq AND m.type = 'assistant'
      AND (?2 IS NOT NULL OR json_extract(m.data, '$.time.completed') IS NULL OR (
        json_extract(m.data, '$.error') IS NOT NULL AND NOT (
          json_extract(m.data, '$.model.providerID') IS 'openai'
          AND json_extract(m.data, '$.error.type') IS 'provider.transport'
          AND instr(coalesce(json_extract(m.data, '$.error.message'), ''), ?3) > 0
        )
      ))
      AND EXISTS (SELECT 1 FROM json_each(${content("m")}) WHERE json_extract(value, '$.type') != 'reasoning')
  ) AS partial
  FROM input JOIN session_v2 s ON s.id = ?1
  WHERE input.type != 'idle' AND json_extract(input.data, '$.metadata.automation') IS NULL
    AND NOT EXISTS (SELECT 1 FROM hidden)
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1)
    AND (CASE WHEN ?2 IS NULL THEN s.time_suspended IS NOT NULL
      ELSE s.time_suspended IS NULL AND ?2 = (SELECT max(seq) FROM session_message WHERE session_id = ?1)
        AND NOT EXISTS (SELECT 1 FROM session_v2 WHERE parent_id = ?1 AND time_suspended IS NOT NULL) END)`;

const inspect = (store: string, id: string, failed?: number) =>
  opened(store, (db) =>
    db
      .query<{ id: string; partial: number }, [string, number | null, string]>(safety)
      .get(id, failed ?? null, interrupted),
  );

const report = `${lineage}
  SELECT json_extract(a.data, '$.model.providerID') AS providerID, json_extract(a.data, '$.model.id') AS id,
    json_extract(i.data, '$.error.type') AS type, json_extract(i.data, '$.error.message') AS message,
    json_extract(i.data, '$.error.status') AS status, json_extract(i.data, '$.error.retryAfterMs') AS retryAfterMs
  FROM session_v2 c JOIN session_message i ON i.session_id = c.id JOIN session_message a ON a.session_id = c.id
  JOIN session_message notice ON notice.session_id = ?1 AND notice.id = ?3 AND notice.type = 'synthetic'
  WHERE c.parent_id = ?1 AND c.id = ?2 AND c.time_suspended IS NULL AND c.idle_outcome = 'failed'
    AND NOT EXISTS (SELECT 1 FROM hidden)
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND type = 'idle' AND seq > notice.seq)
    AND json_extract(c.metadata, '$.closed') IS NULL AND c.time_archived IS NULL
    AND i.seq = (SELECT max(seq) FROM session_message WHERE session_id = c.id) AND i.type = 'idle'
    AND i.time_created <= notice.time_created AND a.type = 'assistant'
    AND a.seq = (SELECT max(seq) FROM session_message WHERE session_id = c.id AND seq < i.seq AND type != 'model-switched')
    AND json_extract(a.data, '$.error.type') = json_extract(i.data, '$.error.type')
    AND json_extract(a.data, '$.error.message') = json_extract(i.data, '$.error.message')`;

const failedChild = Schema.is(
  Schema.Struct({ source: Schema.Literal("subagent"), state: Schema.Literal("error"), childID: Schema.String }),
);

async function handoff(store: string, event: SessionContext, lead: boolean) {
  const messages: Message[] = event.messages;
  const start = messages.findLastIndex((message) => message.role === "assistant") + 1;
  for (let i = start; i < messages.length; i++) {
    const { id, metadata } = messages[i];
    if (!failedChild(metadata) || !id) continue;
    const child = opened(store, (db) =>
      db.query<Ref & Failure, [string, string, string]>(report).get(event.sessionID, metadata.childID, id),
    );
    if (!child || !confirmed(metadata.childID, child, child)) continue;
    const text = [
      `Quota stopped ${metadata.childID} on ${format(child)}. Check lanes, writes, tools and outstanding work before resuming only the remaining work.`,
      "Honor user pins and council seats. Exclude every actual builder model from review. Never replay partial steps or duplicate a writer.",
      `If no safe choice remains, continue independent work and explain the quota block. ${lead ? "If a confirmed reset blocks everything, park this session until then." : "For a confirmed reset that blocks everything, load park. Propose the time with ask:true unless Cullyn already agreed to it."}`,
    ].join(" ");
    const message = messages[i];
    messages[i] = { ...message, content: [...message.content, { type: "text", text: `\n\n${text}` }] };
  }
}

async function parkBlocked(
  ctx: Plugin.Context,
  store: string,
  parking: ReturnType<typeof timers>,
  { pending, event }: { pending: Blocked; event: SessionExecutionFailed },
) {
  const { sessionID } = event.data;
  const session = await ctx.session.get({ sessionID });
  const lead = leads(session);
  const park = await build(
    {
      why: "Quota blocked all available fallback models",
      next: `Check which model reopened. Resume the approved work from ${pending.input} where ${format(pending.model)} stopped, without repeating completed steps.`,
      wake: lead
        ? { kind: "wait", at: Math.max(pending.reset, Date.now() + 61_000) }
        : { kind: "time", at: pending.reset },
      resume: true,
    },
    sessionID,
  );
  if (!current(session, pending.model) || session.time.busy !== pending.busy || session.outcome !== "failed") return;
  const last = inspect(store, sessionID, event.durable.seq);
  if (last?.id !== pending.input || last.partial || pending.reset <= Date.now()) return;
  if (lead) await parking.set(session, park, "direct");
  else await ctx.session.update({ sessionID, metadata: { ...session.metadata, park } });
}

function attempt(run: Turn, event: SessionRetry) {
  if (run.primary !== event.model) return false;
  run.primary = undefined;
  if (event.attempt !== 2 && event.attempt !== (run.attempt ?? 0) + 1) return false;
  run.attempt = event.attempt;
  return confirmed(event.sessionID, event.model, event.error);
}

async function retryChild(ctx: Plugin.Context, store: string, event: SessionRetry, run: Turn) {
  const fiber = Fiber.getCurrent();
  const { sessionID, model, agent } = event;
  const child = await ctx.session.get({ sessionID });
  if (!child.parentID) return;
  event.decision = { retry: false };
  if (!fiber || !current(child, model, agent)) return;
  const input = inspect(store, sessionID);
  if (!input || input.partial) return;
  const allowed = policy(child.metadata?.laneFallback);
  const fallback = await restrict(store, child.parentID, agent, allowed);
  if (!fallback?.length) return;
  const { data } = await ctx.model.list({ types: ["chat"] });
  const next = await nextChild(model, data, tried(run, input.id, model), fallback);
  if (!next) return;
  const fresh = await ctx.session.get({ sessionID });
  const last = inspect(store, sessionID);
  if (last?.id !== input.id || last.partial || fiber.pollUnsafe()) return;
  if (!unchanged(child, fresh) || !current(fresh, model, agent)) return;
  await ctx.session.switchModel({ sessionID, model: next });
  event.decision = { retry: true, delay: 0 };
}

function unchanged(before: Session, after: Session) {
  return (
    after.parentID === before.parentID &&
    after.time.busy === before.time.busy &&
    isDeepStrictEqual(after.metadata?.laneFallback, before.metadata?.laneFallback)
  );
}

function tried(run: Turn, input: string, model: Ref) {
  if (run.input !== input) {
    run.input = input;
    run.tried.clear();
  }
  return run.tried.add(model.id);
}

export async function recovery(ctx: Plugin.Context, store: string, fail: (error: unknown) => void) {
  const runs = new WeakMap<Fiber.Fiber<unknown, unknown>, Turn>();
  const blocked = new Map<string, Blocked>();
  const list = () => ctx.model.list({ types: ["chat"] }).then(({ data }) => data);

  await ctx.session.hook("model.request", ({ kind, model }) => {
    const fiber = Fiber.getCurrent();
    if (!fiber) return;
    const run = runs.get(fiber) ?? { tried: new Set<string>() };
    run.primary = kind === "primary" ? model : undefined;
    runs.set(fiber, run);
  });

  const retry = async (event: SessionRetry) => {
    const fiber = Fiber.getCurrent();
    if (!fiber) return;
    const run = runs.get(fiber);
    const { sessionID, error, model } = event;
    if (!run || !attempt(run, event)) return;
    if (event.agent !== "collab") return retryChild(ctx, store, event, run);
    const input = inspect(store, sessionID);
    if (!input) return;
    tried(run, input.id, model);
    const { open, reset } = input.partial
      ? { open: [], reset: undefined }
      : await alternatives(await list(), run.tried, "root");
    await serial(sessionID, async () => {
      const session = await ctx.session.get({ sessionID });
      const busy = session.time.busy;
      if (
        busy === undefined ||
        !current(session, model) ||
        fiber.pollUnsafe() ||
        inspect(store, sessionID)?.id !== input.id
      )
        return;
      const [next] = open;
      if (next) {
        await assign(ctx, sessionID, next);
        const at = Date.now();
        if (!metered.has(model.providerID))
          cooldowns.set(key(model), { at, until: at + (error.retryAfterMs || cooldown) });
        event.decision = { retry: true, delay: 0 };
        await recordRecovery(ctx, session, next);
        return;
      }
      event.decision = { retry: false };
      if (reset !== undefined) blocked.set(sessionID, { input: input.id, busy, model, reset, error });
    });
  };
  await ctx.session.hook("retry", (event) => retry(event).catch(fail));

  return {
    notify: (session: Session, event: SessionContext) =>
      eligible(session) && handoff(store, event, leads(session)).catch(fail),
    settle: (event: Extract<OpenCodeEvent, { type: (typeof terminal)[number] }>) => {
      const { sessionID } = event.data;
      const pending = blocked.get(sessionID);
      blocked.delete(sessionID);
      if (
        !pending ||
        event.type !== "session.execution.failed" ||
        event.data.error.type !== pending.error.type ||
        event.data.error.message !== pending.error.message
      )
        return;
      return (parking: ReturnType<typeof timers>) => parkBlocked(ctx, store, parking, { pending, event });
    },
  };
}
