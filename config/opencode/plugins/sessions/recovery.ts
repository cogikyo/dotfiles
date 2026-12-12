import type { OpenCodeEvent, SessionExecutionFailed } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext, SessionRetry } from "@opencode/plugin/promise/session";
import { Fiber, Schema } from "effect";
import { all, limited, quotaDelay } from "../anthropic/pool.ts";
import { alternatives, format, type Ref } from "../lanes/pick.ts";
import { opened } from "../mail/store.ts";
import { content } from "./query.ts";
import { limit } from "./rpc.ts";
import { tag } from "./tags.ts";
import { build } from "./wake.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Failure = Pick<SessionRetry["error"], "type" | "message" | "status" | "retryAfterMs">;
type Turn = { input?: string; tried: Set<string>; primary?: Ref; attempt?: number };
type Blocked = { input: string; busy: number; model: Ref; reset: number; error: Failure };
type Message = { id?: string; role: string; metadata?: unknown; content: readonly unknown[] };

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
    !session.parentID &&
    !session.id.startsWith("ses_aut_") &&
    !session.revert &&
    session.time.archived === undefined &&
    session.metadata?.closed === undefined &&
    session.metadata?.park === undefined &&
    !marked?.state &&
    !marked?.flags.includes("refusals")
  );
}

function current(session: Session, model: Ref) {
  const selected = session.model;
  return (
    eligible(session) &&
    session.metadata?.pinned !== true &&
    (!session.agent || session.agent === "collab") &&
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
      AND (?2 IS NOT NULL OR json_extract(m.data, '$.time.completed') IS NULL OR json_extract(m.data, '$.error') IS NOT NULL)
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
    db.query<{ id: string; partial: number }, [string, number | null]>(safety).get(id, failed ?? null),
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
    AND a.seq = (SELECT max(seq) FROM session_message WHERE session_id = c.id AND seq < i.seq)
    AND json_extract(a.data, '$.error.type') = json_extract(i.data, '$.error.type')
    AND json_extract(a.data, '$.error.message') = json_extract(i.data, '$.error.message')`;

const failedChild = Schema.is(
  Schema.Struct({ source: Schema.Literal("subagent"), state: Schema.Literal("error"), childID: Schema.String }),
);

async function handoff(ctx: Plugin.Context, store: string, event: SessionContext) {
  const messages: Message[] = event.messages;
  const start = messages.findLastIndex((message) => message.role === "assistant") + 1;
  const failures = new Map<number, string>();
  const tried = new Set<string>();
  for (let i = start; i < messages.length; i++) {
    const { id, metadata } = messages[i];
    if (!failedChild(metadata) || !id) continue;
    const child = opened(store, (db) =>
      db.query<Ref & Failure, [string, string, string]>(report).get(event.sessionID, metadata.childID, id),
    );
    if (!child || !confirmed(metadata.childID, child, child)) continue;
    failures.set(i, metadata.childID);
    tried.add(child.id);
  }
  if (!failures.size) return;
  const { data } = await ctx.model.list({ types: ["chat"] });
  const { open } = await alternatives(data, tried, "child");
  for (const [i, id] of failures) {
    const text = [
      `Quota stopped ${id}. Keep unrelated work moving. Check its writes, tools and outstanding work before taking over.`,
      "Honor user pins. A reviewer must not use the model that built the change. Never duplicate a writer or switch a running lane.",
      "To replace it, confirm it is idle, close it with lanes_close, then launch a fresh lane for only the remaining work.",
      open.length
        ? `Consider in order, skipping attempted or incompatible models: ${open.map(format).join(", ")}.`
        : "No listed fallback is open.",
      "Only park a blocked root if no safe choice remains and a quota reset is confirmed. Use a time wake at that reset with resume:true and the exact remaining step; otherwise surface the blocker.",
    ].join(" ");
    const message = messages[i];
    messages[i] = { ...message, content: [...message.content, { type: "text", text: `\n\n${text}` }] };
  }
}

async function parkBlocked(ctx: Plugin.Context, store: string, pending: Blocked, event: SessionExecutionFailed) {
  const { sessionID } = event.data;
  const park = await build(
    {
      why: "Quota blocked all available fallback models",
      next: `Check which model reopened. Resume the approved work from ${pending.input} where ${format(pending.model)} stopped, without repeating completed steps.`,
      wake: { kind: "time", at: pending.reset },
      resume: true,
    },
    sessionID,
    () => ctx.model.list({ types: ["chat"] }).then(({ data }) => data),
  );
  const session = await ctx.session.get({ sessionID });
  if (!current(session, pending.model) || session.time.busy !== pending.busy || session.outcome !== "failed") return;
  const last = inspect(store, sessionID, event.durable.seq);
  if (last?.id !== pending.input || last.partial || pending.reset <= Date.now()) return;
  await ctx.session.update({ sessionID, metadata: { ...session.metadata, park } });
}

function attempt(run: Turn, event: SessionRetry) {
  if (run.primary !== event.model || event.agent !== "collab") return false;
  run.primary = undefined;
  if (event.attempt !== 2 && event.attempt !== (run.attempt ?? 0) + 1) return false;
  run.attempt = event.attempt;
  return confirmed(event.sessionID, event.model, event.error);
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
    const input = inspect(store, sessionID);
    if (!input) return;
    if (run.input !== input.id) {
      run.input = input.id;
      run.tried.clear();
    }
    run.tried.add(model.id);
    const { open, reset } = input.partial
      ? { open: [], reset: undefined }
      : await alternatives(await list(), run.tried, "root");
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
      await ctx.session.switchModel({ sessionID, model: next });
      event.decision = { retry: true, delay: 0 };
      return;
    }
    event.decision = { retry: false };
    if (reset !== undefined) blocked.set(sessionID, { input: input.id, busy, model, reset, error });
  };
  await ctx.session.hook("retry", (event) => retry(event).catch(fail));

  return {
    notify: (session: Session, event: SessionContext) => eligible(session) && handoff(ctx, store, event).catch(fail),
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
      return () => parkBlocked(ctx, store, pending, event);
    },
  };
}
