import { isDeepStrictEqual } from "node:util";
import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext, SessionRetry } from "@opencode/plugin/promise/session";
import { Fiber, Schema } from "effect";
import { limited, quotaDelay } from "../anthropic/pool.ts";
import { alternatives, candidate, format, nextChild, policy, pooled, restrict, type Ref } from "../lanes/pick.ts";
import { reader } from "../mail/store.ts";
import { interrupted } from "../openai/pool.ts";
import { mint } from "../question/ledger.ts";
import { api as questions } from "../question/rpc.ts";
import { Time } from "../usage/rpc.ts";
import { assign, busy, current as saved, explicit, resolved, settled } from "./choices.ts";
import { recordRecovery } from "./defaults.ts";
import { validReason, waitInput } from "./park.ts";
import { picks, pool } from "./picks.ts";
import { content } from "./query.ts";
import { closedUntil, completed, cooling, exhausted, key, switchTo, waiting } from "./quota.ts";
import { watch } from "./refill.ts";
import { active, defaultModel, kind, leads } from "./roles.ts";
import { limit } from "./rpc.ts";
import { tag } from "./tags.ts";
import { pending, type releases } from "./unpark.ts";
import { Changed, resumable, type timers } from "./wait.ts";
import { serial } from "./writes.ts";

const opened = reader("sessions-recovery");

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Failure = Pick<SessionRetry["error"], "type" | "message" | "status" | "retryAfterMs">;
type Turn = { input?: string; tried: Set<string>; primary?: Ref; attempt?: number };
type Message = { id?: string; role: string; metadata?: unknown; content: readonly unknown[] };

const valid = Schema.is(Time);
const unavailable = Schema.is(Schema.Struct({ type: Schema.Literal("rpc.unavailable") }));
type FailureEvent = { created: number; durable: { seq: number }; data: { sessionID: string; error: Failure } };

function announced(message: string, now: number) {
  const parts = /\bResets in (?=\d)(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?\.?$/u.exec(message);
  if (!parts) return;
  const [days, hours, minutes, seconds] = parts.slice(1).map((value) => Number(value ?? 0));
  const at = now + (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  if (valid(at)) return at;
}

async function resetAt(models: Parameters<typeof candidate>[0], { providerID, id }: Ref, error: Failure, at: number) {
  if (providerID === "agy") {
    const reset = announced(error.message, at);
    if (reset !== undefined) return reset;
  }
  const { reset } = await candidate(models, { providerID: pooled(providerID), modelID: id }, "root");
  if (valid(reset) && reset > at) return reset;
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
  if (model.providerID === "agy" && error.type !== "provider.quota") return false;
  if (error.type !== "provider.rate-limit" && error.type !== "provider.quota") return true;
  if (error.status === 401 || error.status === 403) return false;
  if (error.type === "provider.quota") return true;
  if (pooled(model.providerID) === pool) return limited(sessionID);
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

function root(session: Session) {
  return (
    !session.parentID &&
    session.metadata?.automation === undefined &&
    (session.agent ?? "collab") === "collab" &&
    eligible(session)
  );
}

function current(session: Session, model: Ref, agent: string) {
  const selected = session.model;
  if (!session.parentID || !selected || session.time.busy === undefined || session.agent !== agent) return false;
  return (
    eligible(session) &&
    session.metadata?.pinned !== true &&
    selected.providerID === model.providerID &&
    settled(selected, model)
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
  WHERE input.type != 'idle' AND (?2 IS NOT NULL OR json_extract(input.data, '$.metadata.automation') IS NULL OR input.id = ?4)
    AND NOT EXISTS (SELECT 1 FROM hidden)
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1)
    AND (s.parent_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM session_v2 WHERE parent_id = ?1 AND time_suspended IS NOT NULL))
    AND (CASE WHEN ?2 IS NULL THEN s.time_suspended IS NOT NULL
      ELSE s.time_suspended IS NULL AND ?2 = (SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type != 'model-switched') END)`;

function inspect(store: string, id: string, session?: Session, failed?: number) {
  const anchor = session?.metadata?.waitInput;
  const resumed = waitInput(anchor) && anchor.quota && anchor.notice ? anchor.id : null;
  return opened(store, (db) =>
    db
      .query<{ id: string; partial: number }, [string, number | null, string, string | null]>(safety)
      .get(id, failed ?? null, interrupted, resumed),
  );
}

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

const reply = `
  SELECT id AS message, data ->> '$.model.id' AS id, data ->> '$.model.providerID' AS providerID
  FROM session_message WHERE session_id = ?1 AND type = 'assistant'
    AND seq = (SELECT max(seq) FROM session_message WHERE session_id = ?1 AND seq < ?2 AND type != 'model-switched')`;

const failure = `${reply} AND data ->> '$.agent' = 'collab'
    AND data ->> '$.error.type' = ?3 AND data ->> '$.error.message' = ?4`;

type Models = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"];
function label(step: Ref, models: Models) {
  const name =
    picks.find(({ modelID }) => modelID === step.id)?.label ??
    models.find(({ id, providerID }) => id === step.id && providerID === step.providerID)?.name;
  return name && validReason(`${name} reached its usage limit`) ? name : "This model";
}

async function offer(session: Session, step: Ref, models: Models, reset?: number) {
  const choices = await alternatives(models, new Set([step.id]), "root");
  let next = choices.reset;
  const open: string[] = [];
  for (const { model, roomAt } of choices.open) {
    const capped = closedUntil(model, 0, roomAt);
    if (!capped) open.push(model.id);
    else next = Math.min(next ?? Infinity, capped);
  }
  if (!open.length && next) {
    if (!reset || next < reset) return { offerAt: next };
    return {};
  }
  const choice = saved();
  const role = active(session);
  const preferred = choice
    ? resolved(choice, session.id, explicit(session)).model.id
    : role && defaultModel(kind(role)).modelID;
  const first = preferred ? open.indexOf(preferred) : -1;
  if (first > 0) open.unshift(...open.splice(first, 1));
  return { offer: { id: mint(), model: label(step, models), open } };
}

async function parkBlocked(
  ctx: Plugin.Context,
  store: string,
  parking: ReturnType<typeof timers>,
  event: FailureEvent,
  retry = true,
) {
  const { sessionID, error } = event.data;
  const session = await ctx.session.get({ sessionID });
  if (!root(session) || session.outcome !== "failed") return;
  if (session.time.busy === undefined || session.time.busy > event.created) return;
  const step = opened(store, (db) =>
    db
      .query<Ref & { message: string }, [string, number, string, string]>(failure)
      .get(sessionID, event.durable.seq, error.type, error.message),
  );
  if (!step || pending(session)?.refill?.quota === step.message || !confirmed(sessionID, step, error)) return;
  const { data } = await ctx.model.list({ types: ["chat"] });
  const reset = await resetAt(data, step, error, event.created);
  const options = await offer(session, step, data, reset);
  const input = inspect(store, sessionID, session, event.durable.seq);
  if (!input || !resumable(store, session)) return;
  const at = Date.now();
  exhausted(step, event.created, reset);
  try {
    await parking.set(
      session,
      {
        why: `${label(step, data)} reached its usage limit`,
        next: "Check what already ran before continuing the approved work. Do not repeat finished tool calls",
        wake: {
          kind: "wait",
          ...(reset && { at: Math.max(reset + 60_000, at + 61_000) }),
          ...(options.offerAt && { offerAt: options.offerAt }),
        },
        resume: true,
        by: sessionID,
        at,
        restart: {
          id: input.id,
          quota: step.message,
          ...(reset && { reset }),
          ...(options.offer && { offer: options.offer }),
        },
      },
      "direct",
    );
  } catch (cause) {
    if (!retry || !(cause instanceof Changed)) throw cause;
    await parkBlocked(ctx, store, parking, event, false);
  }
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

const stoppedAt = `${lineage}
  SELECT data ->> '$.model.id' AS id, data ->> '$.model.providerID' AS providerID
  FROM session_message WHERE session_id = ?1 AND id = ?2 AND type = 'assistant'
    AND NOT EXISTS (SELECT 1 FROM hidden)
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1)
    AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id = ?1
      AND newer.seq > session_message.seq AND newer.type NOT IN ('idle', 'model-switched'))`;

export const questionChange = (event: OpenCodeEvent): event is Extract<OpenCodeEvent, { type: `rpc.${string}` }> =>
  event.type === "rpc.question.changed";

export function continuations(
  ctx: Plugin.Context,
  store: string,
  { parking, unparks }: { parking: ReturnType<typeof timers>; unparks: ReturnType<typeof releases> },
  fail: (error: unknown) => void,
) {
  let closed = false;
  const refill = watch(store, ctx, unparks, fail);
  const alarms = new Map<string, ReturnType<typeof setTimeout>>();
  const cancel = (id: string) => {
    clearTimeout(alarms.get(id));
    alarms.delete(id);
  };
  const recheck = (id: string, at: number) => {
    if (closed) return;
    cancel(id);
    const timer = setTimeout(
      () => {
        alarms.delete(id);
        void resume(id);
      },
      Math.min(2_147_483_647, Math.max(0, at - Date.now())),
    );
    timer.unref();
    alarms.set(id, timer);
  };
  const resume = (sessionID: string, card?: string) =>
    serial(sessionID, async () => {
      if (closed) return;
      const session = await ctx.session.get({ sessionID });
      const wait = waiting(session);
      if (!wait || session.parentID || (card && wait.input.offer?.id !== card)) return;
      if (await parking.stop(session)) return;
      const { park, input } = wait;
      const interruptedAt = (now: Session) =>
        now.outcome === "failed" &&
        !busy(now) &&
        !now.revert &&
        waiting(now)?.park.at === park.at &&
        resumable(store, now) &&
        opened(store, (db) => db.query<Ref, [string, string]>(stoppedAt).get(sessionID, input.quota));
      const failed = interruptedAt(session);
      if (!failed) return;
      if (session.model && key(session.model) !== key(failed)) {
        exhausted(failed, Date.now(), input.reset);
        return unparks.switched(session, park.at);
      }
      const refresh = async (models: Models) => {
        const next = await offer(session, failed, models, input.reset);
        const fresh = await ctx.session.get({ sessionID });
        if (!interruptedAt(fresh) || (fresh.model && key(fresh.model) !== key(failed))) return;
        const { offer: old, ...anchor } = input;
        if (park.wake.kind !== "wait") return;
        const { offerAt: due, ...wake } = park.wake;
        await ctx.session.update({
          sessionID,
          metadata: {
            ...fresh.metadata,
            park: { ...park, wake: { ...wake, ...(next.offerAt && { offerAt: next.offerAt }) } },
            waitInput: { ...anchor, ...(next.offer && { offer: next.offer }) },
          },
        });
      };
      const models = () => ctx.model.list({ types: ["chat"], location: session.location }).then(({ data }) => data);
      if (wait.offerAt) {
        if (wait.offerAt > Date.now()) return recheck(sessionID, wait.offerAt);
        return refresh(await models());
      }
      if (!input.offer) return;
      const { choice } = await ctx.rpc(questions).quota({ sessionID, id: input.offer.id });
      const pick = picks.find(({ label }) => switchTo(label) === choice);
      if (!pick) return;
      const data = await models();
      const { open, roomAt } = await candidate(data, pick, "root");
      if (!open || cooling(open, 0, roomAt)) return refresh(data);
      const before = await ctx.session.get({ sessionID });
      if (!interruptedAt(before) || (before.model && key(before.model) !== key(failed))) return;
      await assign(ctx, sessionID, open);
      const after = await ctx.session.get({ sessionID });
      if (after.model && settled(after.model, open) && interruptedAt(after)) await recordRecovery(ctx, after, open);
    }).catch((error: unknown) => (unavailable(error) ? recheck(sessionID, Date.now() + 1000) : fail(error)));

  const adopt = async () => {
    const rows = opened(store, (db) =>
      db
        .query<
          { id: string; seq: number | null; created: number; error: string | null },
          [string, string | null, number]
        >(`
      SELECT s.id, i.seq, i.time_created AS created, i.data -> '$.error' AS error
      FROM session_v2 s LEFT JOIN session_message i ON i.session_id=s.id AND i.type='idle'
        AND i.seq=(SELECT max(seq) FROM session_message WHERE session_id=s.id AND type='idle')
      WHERE s.parent_id IS NULL AND s.directory = ?1 AND s.workspace_id IS ?2 AND (
        (s.metadata ->> '$.park.wake.kind' = 'wait' AND s.metadata ->> '$.waitInput.quota' IS NOT NULL)
        OR (s.idle_outcome='failed' AND s.time_idle>=?3 AND s.metadata -> '$.park' IS NULL))`)
        .all(ctx.location.directory, ctx.location.workspaceID ?? null, Date.now() - 5 * 60_000),
    );
    await Promise.all(
      rows.map(async ({ id, seq, created, error: raw }) => {
        const error: Failure | null = raw && JSON.parse(raw);
        if (seq && error && limit(error)) {
          await serial(id, () =>
            parkBlocked(ctx, store, parking, { created, durable: { seq }, data: { sessionID: id, error } }),
          ).catch(fail);
        }
        await resume(id);
      }),
    );
  };
  return {
    resume,
    adopt: () => Promise.all([adopt(), refill.adopt()]),
    cancel,
    refill,
    close: () => {
      if (closed) return;
      closed = true;
      refill.close();
      for (const id of alarms.keys()) cancel(id);
    },
  };
}

export async function recovery(ctx: Plugin.Context, store: string, fail: (error: unknown) => void) {
  const runs = new WeakMap<Fiber.Fiber<unknown, unknown>, Turn>();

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
    if (!run || !attempt(run, event)) return;
    if (event.agent !== "collab") return retryChild(ctx, store, event, run);
    const session = await ctx.session.get({ sessionID: event.sessionID });
    if (root(session) && inspect(store, event.sessionID, session) && resumable(store, session))
      event.decision = { retry: false };
  };
  await ctx.session.hook("retry", (event) => retry(event).catch(fail));

  return {
    notify: (session: Session, event: SessionContext) =>
      eligible(session) && handoff(store, event, leads(session)).catch(fail),
    settle: (event: Extract<OpenCodeEvent, { type: (typeof terminal)[number] }>) => {
      if (event.type === "session.execution.succeeded")
        return async () => {
          const model = opened(store, (db) =>
            db
              .query<Ref, [string, number]>(`${reply} AND data ->> '$.error' IS NULL`)
              .get(event.data.sessionID, event.durable.seq),
          );
          if (model) completed(model, event.created);
        };
      if (event.type !== "session.execution.failed" || !limit(event.data.error)) return;
      return (parking: ReturnType<typeof timers>) => parkBlocked(ctx, store, parking, event);
    },
  };
}
