import type { OpenCodeEvent } from "@opencode/client/promise";
import { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { Goal } from "@opencode/schema/goal";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Effect, Fiber, Schema } from "effect";
import { members } from "../done/state.ts";
import { api as focus } from "../focus/rpc.ts";
import { deciding } from "../mail/admission.ts";
import { located, opened } from "../mail/store.ts";
import { review } from "../question/check.ts";
import { api as question } from "../question/rpc.ts";
import { frozen } from "../sessions/hold.ts";
import { parked } from "../sessions/park.ts";
import { active, standsBy } from "../sessions/roles.ts";
import { notice as snoozeNotice } from "../sessions/snooze/recovery.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { Ends, recovery } from "./checkpoint.ts";
import { checkCompact, checkStandby, shouldConclude, type ConcludeMode } from "./guard.ts";
import { due, ladder, STANDBY, type Ref } from "./limits.ts";
import * as live from "./live.ts";
import {
  applyNotes,
  CARRY,
  CHILD,
  decodeRecord,
  description,
  label,
  nudge,
  SUMMARY,
  WAKE,
  type HookMessage,
  type RecordState,
} from "./nudge.ts";
import { read, reader, readings, recent, type Readings } from "./reading.ts";

const CompactInput = Schema.Struct({
  requested: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Set true only when the user explicitly asked to compact this session.",
    }),
  ),
  standby: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: `Assigned Owner, PM or Maintainer only: compact quietly between assignments at ${label(STANDBY)}+ tokens.`,
    }),
  ),
});

const STANDBY_ID = "msg_standby_";
const WEEK = 7 * 86_400_000;
const READINGS = Symbol.for("opencode.compact.readings");

const MediaPart = Schema.Struct({
  type: Schema.Literal("media"),
  media: Schema.Struct({ mediaType: Schema.String }),
});
const ToolFile = Schema.Struct({ type: Schema.Literal("file"), mime: Schema.String });
const ToolContentResult = Schema.Struct({
  type: Schema.Literal("tool-result"),
  result: Schema.Struct({ type: Schema.Literal("content"), value: Schema.Array(Schema.Unknown) }),
});
const isMediaPart = Schema.is(MediaPart);
const isToolFile = Schema.is(ToolFile);
const isToolContentResult = Schema.is(ToolContentResult);

function isImageMime(mime: string) {
  return mime.trim().toLowerCase().startsWith("image/");
}

export function hasImages(messages: readonly HookMessage[]): boolean {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isMediaPart(part) && isImageMime(part.media.mediaType)) return true;
      if (
        isToolContentResult(part) &&
        part.result.value.some((item: unknown) => isToolFile(item) && isImageMime(item.mime))
      )
        return true;
    }
  }
  return false;
}

type Context = Plugin.Context;
type ContextEvent<M extends HookMessage = HookMessage> = {
  readonly sessionID: string;
  readonly model: Ref;
  messages: M[];
};
type Info = Awaited<ReturnType<Context["session"]["get"]>>;
type Message = Awaited<ReturnType<Context["session"]["context"]>>[number];
type Attempt = { cancelled: boolean };
type Guard = <T>(what: string, work: Promise<T>, fallback?: T) => Promise<T | undefined>;
type Fail = (what: string, error: unknown) => void;
type State = ReturnType<typeof createState>;

function busy(state: State, sessionID: string) {
  return state.queued.has(sessionID) || state.compacting.has(sessionID);
}

function freshlyCompacted(messages: readonly Message[]) {
  if (messages.some((message) => message.type === "compaction" && message.status === "running")) return true;
  const [first, ...rest] = messages;
  return (
    first?.type === "compaction" && !rest.some((message) => message.type === "user" || message.type === "assistant")
  );
}

function sameExecution(session: Info, since?: number) {
  if (session.outcome !== undefined && session.outcome !== "succeeded") return false;
  if (session.time.busy !== undefined && (session.time.idle === undefined || session.time.idle < session.time.busy))
    return false;
  if (since !== undefined && session.time.idle !== undefined && session.time.idle !== since) return false;
  return true;
}

function cancelConcluding(state: State, sessionID: string) {
  const activeAttempt = state.concluding.get(sessionID);
  if (activeAttempt) {
    activeAttempt.cancelled = true;
    state.concluding.delete(sessionID);
  }
}

function nudged(sessionID = "") {
  return `nudged/${sessionID}`;
}

function remember<T>(cache: Map<string, Promise<T>>, sessionID: string, load: () => Promise<T>) {
  let known = cache.get(sessionID);
  if (!known) {
    known = load();
    known.catch(() => cache.delete(sessionID));
    cache.set(sessionID, known);
  }
  return known;
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

async function scan(ctx: Context, prefix: string, after?: string): Promise<{ key: string; value: unknown }[]> {
  const page = await ctx.storage.scan({ prefix, after, limit: 1000 });
  return page.next ? [...page.entries, ...(await scan(ctx, prefix, page.next))] : [...page.entries];
}

function shared() {
  const host = globalThis as typeof globalThis & { [READINGS]?: Map<string, Promise<Readings>> };
  return (host[READINGS] ??= new Map());
}

async function discard({ ctx, saved }: State, sessionID: string) {
  const clear = async (): Promise<Readings> => {
    const entries = await scan(ctx, readings(sessionID));
    await Promise.all(entries.map(({ key }) => ctx.storage.remove(key)));
    await ctx.storage.remove(reader(sessionID));
    return new Map();
  };
  const cleared = clear();
  saved.set(sessionID, cleared);
  try {
    await cleared;
  } finally {
    if (saved.get(sessionID) === cleared) saved.delete(sessionID);
  }
}

async function sweep(state: State) {
  const entries = await scan(state.ctx, reader());
  const sessions = entries.map(({ key }) => key.slice(reader().length));
  const keep = recent(state.file, sessions, Date.now() - WEEK);
  for (const id of sessions) if (!keep.has(id) && !state.saved.has(id)) await discard(state, id);
}

async function reconcile(state: State) {
  const { ctx } = state;
  const entries = await scan(ctx, nudged());
  await Promise.all(
    entries.map((entry) =>
      ctx.session.get({ sessionID: entry.key.slice(nudged().length) }).then(
        () => undefined,
        () => ctx.storage.remove(entry.key),
      ),
    ),
  );
  await sweep(state);
}

async function carry({ ctx, file }: State, sessionID: string, id: string) {
  const queued = opened(file, (db) =>
    db.query("SELECT 1 FROM session_inbox WHERE session_id = ? AND id GLOB ? LIMIT 1").get(sessionID, `${CARRY}*`),
  );
  if (!queued) await ctx.session.synthetic({ sessionID, id: CARRY + id, text: WAKE, delivery: "steer", resume: false });
}

async function pendingQuestions(ctx: Context, sessionID: string) {
  const listed = await ctx.rpc(question).list({ root: sessionID });
  return listed.questions.length + listed.omitted;
}

const involved = (state: State, sessionID: string) =>
  state.guard(
    "focus state",
    (async () => {
      const { states } = await state.ctx.rpc(focus).states({ rootIDs: [sessionID] });
      return states[0]?.status === "on";
    })(),
    false,
  );

async function conclude(state: State, sessionID: string, mode: ConcludeMode, since?: number) {
  const { ctx, primary, measureFrom } = state;
  if (busy(state, sessionID) || deciding(undefined, sessionID) || !(await primary(sessionID))) return false;
  cancelConcluding(state, sessionID);
  const attempt: Attempt = { cancelled: false };
  state.concluding.set(sessionID, attempt);
  try {
    const [session, children, messages, openQuestions, inFocus] = await Promise.all([
      ctx.session.get({ sessionID }),
      live.list(ctx, sessionID),
      ctx.session.context({ sessionID }),
      pendingQuestions(ctx, sessionID),
      involved(state, sessionID),
    ]);
    if (
      attempt.cancelled ||
      !state.mine(session.location) ||
      !sameExecution(session, since) ||
      busy(state, sessionID) ||
      deciding(undefined, sessionID) ||
      freshlyCompacted(messages) ||
      parked(session.metadata) ||
      Boolean(session.revert)
    )
      return false;
    const { total, model } = measureFrom(sessionID, session, messages);
    if (
      !shouldConclude({
        root: true,
        compacting: false,
        title: session.title,
        tokens: total,
        model,
        mode,
        focus: inFocus,
        children,
        messages,
        openQuestions,
      })
    )
      return false;
    await ctx.session.compact({ sessionID, delivery: "queue" });
    return true;
  } finally {
    if (state.concluding.get(sessionID) === attempt) state.concluding.delete(sessionID);
  }
}

async function standby(state: State, sessionID: string, messageID: string) {
  const { ctx, file } = state;
  const session = await ctx.session.get({ sessionID });
  if (!standsBy(active(session))) return "Standby needs an assigned Owner, PM or Maintainer at this root.";
  if (busy(state, sessionID)) return "Compaction is already running.";
  if (deciding(undefined, sessionID)) return "Finish or resolve the pending review before standby.";
  const [{ flow }, goal, children, messages, notes, openQuestions] = await Promise.all([
    ctx.rpc(workflow).state({ sessionID }),
    ctx.rpc(Goal.Definition).get({ sessionID }),
    live.list(ctx, sessionID),
    ctx.session.context({ sessionID }),
    live.notes(sessionID),
    pendingQuestions(ctx, sessionID),
  ]);
  if (flow || (goal && goal.status !== "complete")) return "Standby must wait for the workflow or goal to finish.";
  const work = checkStandby({ session, children, messages, messageID, openQuestions });
  if (work) return work;
  if (frozen(file, session)) return "Standby must wait for the session hold to be released.";
  const tree = members(file, sessionID, session.time.busy);
  if (!tree.some((member) => member.id === sessionID) || tree.some((member) => member.active))
    return "Handle pending input and finish active jobs and lanes before standby.";
  if (notes.state !== "written" || !notes.text.trim()) return `Save the handoff in ${notes.file} before standby.`;
  return state.seedTokens(sessionID, messages) >= STANDBY && { session, messages };
}

async function quiet(state: State, sessionID: string, messageID: string) {
  const ready = await standby(state, sessionID, messageID);
  if (!ready || typeof ready === "string") return;
  if (review({ sessionID, ...ready, standby: true, background: [] }).action !== "skip") return;
  if (busy(state, sessionID) || deciding(undefined, sessionID)) return;
  const id = `${STANDBY_ID}${sessionID}_${crypto.randomUUID()}`;
  await state.ctx.session.compact({ sessionID, id, delivery: "queue" });
}

async function annotate<M extends HookMessage>(state: State, event: ContextEvent<M>) {
  const { sessionID, model } = event;
  if (!(await state.primary(sessionID))) return;
  state.models.set(sessionID, model);
  const current = await state.epoch(sessionID);
  let stored = await state.record(sessionID, current);
  const tail = event.messages.at(-1);
  const anchorable =
    !busy(state, sessionID) && event.messages.length > 1 && tail?.role === "user" && typeof tail.id === "string";
  if (anchorable && state.armed.delete(sessionID)) {
    const next = due(await state.size(sessionID), stored.highest, model);
    if (next) {
      const running = await state.guard(
        "workflow status",
        state.ctx
          .rpc(workflow)
          .state({ sessionID })
          .then(({ flow }) => flow?.status === "active"),
        false,
      );
      const text = nudge(sessionID, next, ladder(model), running);
      const notes = [...stored.notes, { kind: next.kind, anchorID: tail.id, text }];
      await state.ctx.storage.set(nudged(sessionID), { epoch: current, notes });
      stored = { epoch: current, highest: next.kind, notes };
      state.records.set(sessionID, Promise.resolve(stored));
    }
  }
  if (stored.notes.length) event.messages = applyNotes(event.messages, stored.notes);
}

async function measure(state: State, event: SessionContext) {
  const { sessionID, model, messages } = event;
  const [root, saved] = await Promise.all([state.primary(sessionID), state.reading(sessionID)]);
  event.messages = await read(state, { sessionID, root, model, messages, saved });
}

function resetLocation(state: State, sessionID: string) {
  cancelConcluding(state, sessionID);
  for (const cache of [
    state.queued,
    state.compacting,
    state.tokens,
    state.epochs,
    state.records,
    state.owned,
    state.armed,
    state.pendingCompact,
  ])
    cache.delete(sessionID);
}

async function forget(state: State, sessionID: string) {
  resetLocation(state, sessionID);
  state.models.delete(sessionID);
  state.primaries.delete(sessionID);
  await state.guard("clear session state", state.ctx.storage.remove(nudged(sessionID)));
  await state.guard("clear context readings", discard(state, sessionID));
}

const watched = [
  "session.deleted",
  "session.moved",
  "session.revert.staged",
  "session.model.selected",
  "session.step.started",
  "session.step.ended",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.cancelled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
] as const;
type Watched = Extract<OpenCodeEvent, { type: (typeof watched)[number] }>;

async function track(state: State, event: Watched) {
  const { models, owned, armed, pendingCompact, queued, guard } = state;
  switch (event.type) {
    case "session.deleted":
      return forget(state, event.data.sessionID);
    case "session.moved":
      resetLocation(state, event.data.sessionID);
      return;
    case "session.revert.staged":
      cancelConcluding(state, event.data.sessionID);
      return;
    case "session.model.selected":
    case "session.step.started":
      models.set(event.data.sessionID, event.data.model);
      return;
    case "session.execution.started":
      cancelConcluding(state, event.data.sessionID);
      return;
    case "session.inbox.enqueued": {
      const { sessionID, inboxID, item } = event.data;
      cancelConcluding(state, sessionID);
      if (item.type === "compaction") queued.set(sessionID, inboxID);
      return;
    }
    case "session.inbox.cancelled": {
      const { sessionID, inboxID } = event.data;
      if (queued.get(sessionID) === inboxID) queued.delete(sessionID);
      return;
    }
    case "session.compaction.started":
    case "session.compaction.failed": {
      const { sessionID, inputID } = event.data;
      if (queued.get(sessionID) === inputID) queued.delete(sessionID);
      return;
    }
    case "session.execution.succeeded": {
      const { sessionID } = event.data;
      const pending = pendingCompact.get(sessionID);
      pendingCompact.delete(sessionID);
      const wasOwned = owned.delete(sessionID);
      if (wasOwned) armed.add(sessionID);
      if (typeof pending === "string" && wasOwned)
        void guard(
          pending === "compact" ? "deferred compact" : "compact at workflow end",
          conclude(state, sessionID, pending, event.created),
        );
      return;
    }
    case "session.execution.failed":
    case "session.execution.interrupted": {
      const { sessionID } = event.data;
      cancelConcluding(state, sessionID);
      pendingCompact.delete(sessionID);
      if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
      owned.delete(sessionID);
      armed.delete(sessionID);
      return;
    }
  }
}

function act(state: State, event: Watched) {
  const { tokens, compacting, owned, armed, pendingCompact, epochs, records, saved } = state;
  if (event.type === "session.step.ended") {
    const { sessionID } = event.data;
    tokens.set(sessionID, TokenUsage.total(event.data.tokens));
    owned.add(sessionID);
    return;
  }
  if (event.type === "session.compaction.started") {
    const { sessionID } = event.data;
    cancelConcluding(state, sessionID);
    compacting.add(sessionID);
    pendingCompact.delete(sessionID);
  }
  if (event.type === "session.compaction.ended") {
    const { sessionID } = event.data;
    tokens.delete(sessionID);
    compacting.delete(sessionID);
    epochs.delete(sessionID);
    records.delete(sessionID);
    saved.delete(sessionID);
    owned.delete(sessionID);
    armed.delete(sessionID);
  }
  if (event.type === "session.compaction.failed") compacting.delete(event.data.sessionID);
}

function createState(ctx: Context, fail: Fail) {
  const tokens = new Map<string, number>();
  const models = new Map<string, Ref>();
  const primaries = new Map<string, Promise<boolean>>();
  const epochs = new Map<string, Promise<string>>();
  const records = new Map<string, Promise<RecordState>>();
  const saved = shared();
  const guard: Guard = (what, work, fallback) =>
    work.catch((error: unknown) => {
      fail(what, error);
      return fallback;
    });
  const seedTokens = (sessionID: string, messages: readonly Message[]) => {
    const last = messages.findLast((message) => message.type === "assistant" && message.tokens !== undefined);
    const seeded = last?.type === "assistant" && last.tokens ? TokenUsage.total(last.tokens) : 0;
    tokens.set(sessionID, seeded);
    return seeded;
  };
  const size = async (sessionID: string) => {
    const known = tokens.get(sessionID);
    if (known !== undefined) return known;
    return seedTokens(sessionID, await ctx.session.context({ sessionID }));
  };
  const measureFrom = (sessionID: string, session: Info, messages: readonly Message[]) => {
    const total = tokens.get(sessionID) ?? seedTokens(sessionID, messages);
    const lastModel = messages.findLast((message) => message.type === "assistant")?.model;
    const model = session.model ?? models.get(sessionID) ?? lastModel;
    if (model) models.set(sessionID, model);
    return { total, model };
  };
  const record = async (sessionID: string, current: string) => {
    const known = records.get(sessionID);
    if (known) {
      const resolved = await known;
      if (resolved.epoch === current) return resolved;
      records.delete(sessionID);
    }
    return remember(records, sessionID, async () => decodeRecord(await ctx.storage.get(nudged(sessionID)), current));
  };
  const reading = (sessionID: string) =>
    remember(saved, sessionID, async () => {
      const prefix = readings(sessionID);
      const entries = await scan(ctx, prefix);
      return new Map(
        entries.flatMap(({ key, value }) => (typeof value === "string" ? [[key.slice(prefix.length), value]] : [])),
      );
    });
  return {
    ctx,
    file: located(ctx.app.channel),
    guard,
    tokens,
    models,
    primaries,
    epochs,
    records,
    saved,
    concluding: new Map<string, Attempt>(),
    queued: new Map<string, string>(),
    compacting: new Set<string>(),
    owned: new Set<string>(),
    armed: new Set<string>(),
    pendingCompact: new Map<string, ConcludeMode | { messageID: string }>(),
    mine: (location?: { directory: string; workspaceID?: string }) =>
      location?.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID,
    primary: (sessionID: string) =>
      remember(primaries, sessionID, () => ctx.session.get({ sessionID }).then((session) => !session.parentID)),
    epoch: (sessionID: string) =>
      remember(epochs, sessionID, () =>
        ctx.session.context({ sessionID }).then(([first]) => (first?.type === "compaction" ? first.id : "none")),
      ),
    record,
    reading,
    size,
    seedTokens,
    measureFrom,
  };
}

export default Plugin.define({
  id: "compact",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("compact: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail: Fail = (what, error) => log(Effect.logError(`compact: ${what} failed`, { error: explain(error) }));
    const state = createState(ctx, fail);

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "compact",
        description,
        input: CompactInput,
        options: { codemode: false },
        execute: async (input, context) => {
          if (input.standby) {
            if (input.requested) throw new Error("Standby cannot be combined with requested compaction.");
            const { sessionID, messageID } = context;
            const ready = await standby(state, sessionID, messageID);
            if (typeof ready === "string") throw new Error(ready);
            if (!ready) return { content: `Below ${label(STANDBY)}. End the turn without retrying.` };
            state.pendingCompact.set(sessionID, { messageID });
            return { content: "End the turn. If still eligible at idle, standby compacts without a follow-up." };
          }
          const root = await state.primary(context.sessionID);
          if (!root || input.requested) {
            cancelConcluding(state, context.sessionID);
            state.pendingCompact.delete(context.sessionID);
            await ctx.session.compact({ sessionID: context.sessionID, delivery: "queue" });
            return {
              content: "Compaction queued. It runs when this turn ends; finish the turn without starting new work.",
            };
          }
          const [session, children, messages, openQuestions, inFocus] = await Promise.all([
            ctx.session.get({ sessionID: context.sessionID }),
            live.list(ctx, context.sessionID),
            ctx.session.context({ sessionID: context.sessionID }),
            pendingQuestions(ctx, context.sessionID),
            involved(state, context.sessionID),
          ]);
          const { total, model } = state.measureFrom(context.sessionID, session, messages);
          const reason = checkCompact({
            root,
            requested: input.requested,
            title: session.title,
            tokens: total,
            model,
            focus: inFocus,
            children,
            messages,
            openQuestions,
          });
          if (reason) throw new Error(reason);
          if (deciding(undefined, context.sessionID))
            throw new Error(
              "compact: refused because a pending review or decision is open for the user. Finish the turn so the user can respond before compacting.",
            );
          if (!busy(state, context.sessionID)) state.pendingCompact.set(context.sessionID, "compact");
          return {
            content:
              "Compaction queued. It runs when this turn ends if no children are running and no question is open; finish the turn without starting new work.",
          };
        },
      }),
    );

    await ctx.session.hook("context", async (event) => {
      await state.guard("context nudge", annotate(state, event));
      await state.guard("context readings", measure(state, event));
    });

    await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      const pending = state.pendingCompact.get(sessionID);
      if (typeof pending !== "object") return;
      state.pendingCompact.delete(sessionID);
      if (!background.length) await state.guard("standby", quiet(state, sessionID, pending.messageID));
    });

    await ctx.session.hook("compaction", async (event) => {
      const { sessionID } = event;
      const session = await state.guard("compaction session lookup", ctx.session.get({ sessionID }));
      if (!session || session.parentID) {
        event.system.push({ type: "text", text: session ? `${SUMMARY}\n${CHILD}` : SUMMARY });
        return;
      }
      const park = parked(session.metadata);
      const messages = await state.guard("running compaction", ctx.session.context({ sessionID }));
      const running = messages?.findLast((message) => message.type === "compaction" && message.status === "running");
      const isStandby = running?.id.startsWith(STANDBY_ID);
      const isSnooze = running?.id.startsWith("msg_snooze_checkpoint_");
      if (
        running?.type === "compaction" &&
        running.reason === "manual" &&
        !isStandby &&
        !isSnooze &&
        !park &&
        !running.id.startsWith("msg_park_")
      )
        await state.guard(
          `queue follow-up for ${sessionID} compaction ${running.id}`,
          carry(state, sessionID, running.id),
        );
      const summary = await live
        .build(ctx, sessionID, state.file, fail, hasImages(event.messages), park, isStandby)
        .catch((error: unknown) => {
          fail("checkpoint", error);
          return `${recovery(sessionID, park, isStandby)}\n\nThe checkpoint could not be built: ${explain(error)}`;
        });
      const project =
        isSnooze &&
        (await state.guard(
          "project hold",
          Promise.resolve().then(() => snoozeNotice(state.file, sessionID)),
        ));
      event.result = {
        summary: isSnooze
          ? `Project checkpoint for ${sessionID}. Not a wake. Recheck current holds before recovery.\n${project || ""}\n${summary.slice(summary.indexOf("\n") + 1)}`
          : summary,
        metadata: { keepID: null },
      };
    });

    await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool !== "workflow" || event.status !== "completed" || !Schema.is(Ends)(event.input)) return;
      if (!(await state.guard("workflow end session lookup", state.primary(event.sessionID), false))) return;
      if (!state.pendingCompact.has(event.sessionID) && !busy(state, event.sessionID))
        state.pendingCompact.set(event.sessionID, "workflow");
    });

    const controller = new AbortController();
    const watch = async () => {
      for await (const event of ctx.event.subscribe({ types: watched, signal: controller.signal })) {
        await track(state, event);
        if (state.mine(event.location)) act(state, event);
        else if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          state.queued.delete(event.data.sessionID);
          state.compacting.delete(event.data.sessionID);
        }
      }
    };
    watch().catch((error: unknown) => {
      if (!controller.signal.aborted) fail("event stream", error);
    });
    void state.guard("reconcile saved state", reconcile(state));

    return () => controller.abort();
  },
});
