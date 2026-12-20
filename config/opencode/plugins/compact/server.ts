import type { OpenCodeEvent } from "@opencode/client/promise";
import { Plugin } from "@opencode/plugin";
import { Event } from "@opencode/schema/event";
import { Goal } from "@opencode/schema/goal";
import { SessionMessage } from "@opencode/schema/session-message";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Effect, Fiber, Schema } from "effect";
import { members } from "../done/state.ts";
import { api as drive } from "../drive/rpc.ts";
import { located } from "../mail/store.ts";
import { review } from "../question/check.ts";
import { api as question } from "../question/rpc.ts";
import { parked } from "../sessions/park.ts";
import { active, standsBy } from "../sessions/roles.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { Ends, recovery } from "./checkpoint.ts";
import { checkCompact, checkStandby, shouldConclude, type ConcludeMode } from "./guard.ts";
import { due, ladder, type Ref } from "./limits.ts";
import * as live from "./live.ts";
import {
  applyNotes,
  CHILD,
  decodeRecord,
  description,
  nudge,
  SUMMARY,
  WAKE,
  type HookMessage,
  type RecordState,
} from "./nudge.ts";

const CompactInput = Schema.Struct({
  requested: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Set true only when the user explicitly asked to compact this session.",
    }),
  ),
  standby: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Assigned Owner, PM or Maintainer with Drive on only: compact quietly between assignments at 100K+ tokens.",
    }),
  ),
});

const STANDBY = 100_000;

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
type Request = { id: string; halted: boolean; steered: boolean };
type Guard = <T>(what: string, work: Promise<T>, fallback?: T) => Promise<T | undefined>;
type Fail = (what: string, error: unknown) => void;
type State = ReturnType<typeof createState>;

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

async function reconcile(ctx: Context) {
  const entries = await scan(ctx, nudged());
  await Promise.all(
    entries.map((entry) =>
      ctx.session.get({ sessionID: entry.key.slice(nudged().length) }).then(
        () => undefined,
        () => ctx.storage.remove(entry.key),
      ),
    ),
  );
}

async function resume(state: State, sessionID: string, request: Request, since: number) {
  const { ctx, primary, requests } = state;
  try {
    if (request.id.startsWith("msg_park_") || !(await primary(sessionID))) return;
    await ctx.session.wait({ sessionID });
    const session = await ctx.session.get({ sessionID });
    if (
      request.halted ||
      parked(session.metadata) ||
      session.outcome !== "succeeded" ||
      (session.time.idle ?? 0) < since
    )
      return;
    const [marker, ...after] = await ctx.session.context({ sessionID });
    const continued = after.some((message) => message.type === "user" || message.type === "assistant");
    if (marker?.id !== request.id || request.steered || continued || requests.get(sessionID) !== request) return;
    await ctx.session.synthetic({ sessionID, text: WAKE, delivery: "queue" });
  } finally {
    if (requests.get(sessionID) === request) requests.delete(sessionID);
  }
}

async function pendingQuestions(ctx: Context, sessionID: string) {
  const listed = await ctx.rpc(question).list({ root: sessionID });
  return listed.questions.length + listed.omitted;
}

async function conclude(state: State, sessionID: string, mode: ConcludeMode) {
  const { ctx, compacting, primary, measureFrom } = state;
  if (compacting.has(sessionID) || !(await primary(sessionID))) return false;
  const [session, children, messages, openQuestions] = await Promise.all([
    ctx.session.get({ sessionID }),
    live.list(ctx, sessionID),
    ctx.session.context({ sessionID }),
    pendingQuestions(ctx, sessionID),
  ]);
  const { total, model } = measureFrom(sessionID, session, messages);
  if (parked(session.metadata)) return false;
  if (
    !shouldConclude({
      root: true,
      compacting: false,
      title: session.title,
      tokens: total,
      model,
      mode,
      children,
      messages,
      openQuestions,
    })
  )
    return false;
  await ctx.session.compact({ sessionID, delivery: "queue" });
  return true;
}

async function standby(state: State, sessionID: string, messageID: string) {
  const { ctx, file } = state;
  const session = await ctx.session.get({ sessionID });
  if (!standsBy(active(session))) return "Standby needs an assigned Owner, PM or Maintainer at this root.";
  if (state.compacting.has(sessionID)) return "Compaction is already running.";
  const [status, { flow }, goal, children, messages, notes, openQuestions] = await Promise.all([
    ctx.rpc(drive).state({ sessionID }),
    ctx.rpc(workflow).state({ sessionID }),
    ctx.rpc(Goal.Definition).get({ sessionID }),
    live.list(ctx, sessionID),
    ctx.session.context({ sessionID }),
    live.notes(sessionID),
    pendingQuestions(ctx, sessionID),
  ]);
  if (!status.on || status.root !== sessionID) return "Standby needs Drive on for this root.";
  if (flow || (goal && goal.status !== "complete")) return "Standby must wait for the workflow or goal to finish.";
  const work = checkStandby({ session, children, messages, messageID, openQuestions });
  if (work) return work;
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
  const id = SessionMessage.ID.create();
  const admitted = await state.ctx.session.compact({ sessionID, id, delivery: "queue" });
  if (admitted.id === id) state.quiet.set(sessionID, id);
}

async function annotate<M extends HookMessage>(state: State, event: ContextEvent<M>) {
  const { sessionID, model } = event;
  if (!(await state.primary(sessionID))) return;
  state.models.set(sessionID, model);
  const current = await state.epoch(sessionID);
  let stored = await state.record(sessionID, current);
  const tail = event.messages.at(-1);
  const anchorable =
    !state.compacting.has(sessionID) &&
    !state.requests.has(sessionID) &&
    event.messages.length > 1 &&
    tail?.role === "user" &&
    typeof tail.id === "string";
  if (anchorable && state.armed.delete(sessionID)) {
    const total = await state.size(sessionID);
    const bounds = ladder(model);
    const next = total >= bounds.note ? due(total, stored.highest, model) : undefined;
    if (next) {
      const running = await state.guard(
        "workflow status",
        state.ctx
          .rpc(workflow)
          .state({ sessionID })
          .then(({ flow }) => flow?.status === "active"),
        false,
      );
      const text = nudge(sessionID, next, bounds, running);
      const notes = [...stored.notes, { kind: next.kind, anchorID: tail.id, text }];
      await state.ctx.storage.set(nudged(sessionID), { epoch: current, notes });
      stored = { epoch: current, highest: next.kind, notes };
      state.records.set(sessionID, Promise.resolve(stored));
    }
  }
  if (stored.notes.length) event.messages = applyNotes(event.messages, stored.notes);
}

function resetLocation(state: State, sessionID: string) {
  for (const cache of [
    state.requests,
    state.quiet,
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
}

async function track(state: State, event: OpenCodeEvent) {
  const { models, owned, armed, pendingCompact, requests } = state;
  switch (event.type) {
    case "session.deleted":
      return forget(state, event.data.sessionID);
    case "session.moved":
      resetLocation(state, event.data.sessionID);
      return;
    case "session.model.selected":
    case "session.step.started":
      models.set(event.data.sessionID, event.data.model);
      return;
    case "session.inbox.enqueued": {
      const { sessionID, inboxID, item } = event.data;
      if (item.type === "compaction") requests.set(sessionID, { id: inboxID, halted: false, steered: false });
      const request = requests.get(sessionID);
      if (item.type === "user" && request) request.steered = true;
      return;
    }
    case "session.inbox.cancelled":
      if (requests.get(event.data.sessionID)?.id === event.data.inboxID) requests.delete(event.data.sessionID);
      if (state.quiet.get(event.data.sessionID) === event.data.inboxID) state.quiet.delete(event.data.sessionID);
      return;
    case "session.execution.succeeded": {
      const { sessionID } = event.data;
      pendingCompact.delete(sessionID);
      if (owned.delete(sessionID)) armed.add(sessionID);
      return;
    }
    case "session.execution.failed":
    case "session.execution.interrupted": {
      const { sessionID } = event.data;
      pendingCompact.delete(sessionID);
      if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
      owned.delete(sessionID);
      armed.delete(sessionID);
      const request = requests.get(sessionID);
      if (request) request.halted = true;
      return;
    }
  }
}

async function act(state: State, event: OpenCodeEvent) {
  const { tokens, compacting, owned, armed, pendingCompact, epochs, records, requests, guard } = state;
  if (event.type === "session.step.ended") {
    const { sessionID } = event.data;
    tokens.set(sessionID, TokenUsage.total(event.data.tokens));
    owned.add(sessionID);
    if (event.data.finish !== "tool-calls") {
      const mode = pendingCompact.get(sessionID);
      if (typeof mode === "string") {
        pendingCompact.delete(sessionID);
        await guard(
          mode === "compact" ? "deferred compact" : "compact at workflow end",
          conclude(state, sessionID, mode),
        );
      }
    }
    return;
  }
  if (event.type === "session.compaction.started") {
    const { sessionID } = event.data;
    const id = event.data.inputID ?? SessionMessage.ID.fromEvent(Event.ID.make(event.id));
    const prior = requests.get(sessionID);
    if (state.quiet.get(sessionID) === id) {
      state.quiet.delete(sessionID);
      requests.delete(sessionID);
    } else
      requests.set(sessionID, prior?.id === id ? { ...prior, steered: false } : { id, halted: false, steered: false });
    compacting.set(sessionID, id);
    pendingCompact.delete(sessionID);
  }
  if (event.type === "session.compaction.ended") {
    const { sessionID } = event.data;
    const id = compacting.get(sessionID);
    tokens.delete(sessionID);
    compacting.delete(sessionID);
    epochs.delete(sessionID);
    records.delete(sessionID);
    owned.delete(sessionID);
    armed.delete(sessionID);
    const request = requests.get(sessionID);
    if (request && request.id === id)
      void guard("follow up after compaction", resume(state, sessionID, request, event.created));
  }
  if (event.type === "session.compaction.failed") {
    const { sessionID } = event.data;
    requests.delete(sessionID);
    compacting.delete(sessionID);
  }
}

function createState(ctx: Context, fail: Fail) {
  const tokens = new Map<string, number>();
  const models = new Map<string, Ref>();
  const primaries = new Map<string, Promise<boolean>>();
  const epochs = new Map<string, Promise<string>>();
  const records = new Map<string, Promise<RecordState>>();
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
  return {
    ctx,
    file: located(ctx.app.channel),
    fail,
    guard,
    tokens,
    models,
    primaries,
    epochs,
    records,
    compacting: new Map<string, string>(),
    quiet: new Map<string, string>(),
    owned: new Set<string>(),
    armed: new Set<string>(),
    pendingCompact: new Map<string, ConcludeMode | { messageID: string }>(),
    requests: new Map<string, Request>(),
    mine: (location?: { directory: string; workspaceID?: string }) =>
      location?.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID,
    primary: (sessionID: string) =>
      remember(primaries, sessionID, () => ctx.session.get({ sessionID }).then((session) => !session.parentID)),
    epoch: (sessionID: string) =>
      remember(epochs, sessionID, () =>
        ctx.session.context({ sessionID }).then(([first]) => (first?.type === "compaction" ? first.id : "none")),
      ),
    record,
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
            if (!ready) return { content: "Below 100K. End the turn without retrying." };
            state.pendingCompact.set(sessionID, { messageID });
            return { content: "End the turn. If still eligible at idle, standby compacts without a follow-up." };
          }
          const root = await state.primary(context.sessionID);
          if (!root || input.requested) {
            await ctx.session.compact({ sessionID: context.sessionID, delivery: "queue" });
            return {
              content: "Compaction queued. It runs when this turn ends; finish the turn without starting new work.",
            };
          }
          const [session, children, messages, openQuestions] = await Promise.all([
            ctx.session.get({ sessionID: context.sessionID }),
            live.list(ctx, context.sessionID),
            ctx.session.context({ sessionID: context.sessionID }),
            pendingQuestions(ctx, context.sessionID),
          ]);
          const { total, model } = state.measureFrom(context.sessionID, session, messages);
          const reason = checkCompact({
            root,
            requested: input.requested,
            title: session.title,
            tokens: total,
            model,
            children,
            messages,
            openQuestions,
          });
          if (reason) throw new Error(reason);
          state.pendingCompact.set(context.sessionID, "compact");
          return {
            content:
              "Compaction queued. It runs when this turn ends if no children are running and no question is open; finish the turn without starting new work.",
          };
        },
      }),
    );

    await ctx.session.hook("context", async (event) => {
      await state.guard("context nudge", annotate(state, event));
    });

    await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      const pending = state.pendingCompact.get(sessionID);
      if (typeof pending !== "object") return;
      state.pendingCompact.delete(sessionID);
      if (!background.length) await state.guard("standby", quiet(state, sessionID, pending.messageID));
    });

    await ctx.session.hook("compaction", async (event) => {
      const root = await state.guard("compaction session lookup", state.primary(event.sessionID));
      if (root) {
        const images = hasImages(event.messages);
        const session = await state.guard("checkpoint hold", ctx.session.get({ sessionID: event.sessionID }));
        const park = parked(session?.metadata);
        const summary = await live
          .build(ctx, event.sessionID, state.file, fail, images, park)
          .catch((error: unknown) => {
            fail("checkpoint", error);
            return `${recovery(event.sessionID, park)}\n\nThe checkpoint could not be built: ${explain(error)}`;
          });
        event.result = { summary, metadata: { keepID: null } };
        return;
      }
      event.system.push({ type: "text", text: root === false ? `${SUMMARY}\n${CHILD}` : SUMMARY });
    });

    await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool !== "workflow" || event.status !== "completed" || !Schema.is(Ends)(event.input)) return;
      if (!(await state.guard("workflow end session lookup", state.primary(event.sessionID), false))) return;
      if (!state.pendingCompact.has(event.sessionID)) state.pendingCompact.set(event.sessionID, "workflow");
    });

    const controller = new AbortController();
    const watch = async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        // Inbox and execution events can lack a location; filtering them would bypass follow-up suppression.
        await track(state, event);
        if (state.mine(event.location)) await act(state, event);
        else if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          state.requests.delete(event.data.sessionID);
          state.compacting.delete(event.data.sessionID);
        }
      }
    };
    watch().catch((error: unknown) => {
      if (!controller.signal.aborted) fail("event stream", error);
    });
    void state.guard("reconcile nudges", reconcile(ctx));

    return () => controller.abort();
  },
});
