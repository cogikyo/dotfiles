import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Latch, Option, Schedule, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { unavailable } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import {
  blockedNote,
  choiceNote,
  decision,
  dismissedNote,
  form,
  latest,
  offer,
  routine,
  submitted,
  trace,
  withdrawnNote,
  type Decision,
  type Message,
  type Note,
  type Offer,
  type Propose,
} from "./offer.ts";
import type { Proposal } from "./rpc.ts";
import type { Flow } from "./state.ts";

export type Withdraw = "settled" | "user" | "replaced" | "shutdown" | "gone" | "interrupted";

type Forms = SessionApi<unknown>["form"];
type Edit = (
  root: string,
  change: (before: Flow | undefined) => Flow | undefined | Promise<Flow | undefined>,
) => Promise<unknown>;
type Started = (top: string, before: Flow | undefined, after: Flow) => Promise<string>;
type Run = { file: string; edit: Edit; started: Started; isShutdown: () => boolean };
type Signal =
  | { readonly kind: "reply"; readonly answer: Form.Answer; readonly at: number }
  | { readonly kind: "cancelled" }
  | { readonly kind: "withdrawn"; readonly reason: Withdraw };
type Delivery = {
  readonly note: Note;
  readonly wait: boolean;
};
type Selection = {
  idle: string;
  confirm: () => Promise<boolean>;
};
type Entry = Offer & {
  owner: Set<Entry>;
  directory: string;
  signal: Deferred.Deferred<Signal>;
  ready: Latch.Latch;
  open: boolean;
  withdrawn?: Withdraw;
};

const OFFERS = Symbol.for("opencode.workflow.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry> };
const pending = (host[OFFERS] ??= new Map());

export function invalidate(root: string, reason: Withdraw = "interrupted") {
  const entry = pending.get(root);
  if (!entry) return;
  drop(entry, reason);
}

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const history = `
  SELECT s.time_busy AS busy, s.time_idle AS at,
    s.time_compacting IS NOT NULL AS compacting,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.idle_outcome = 'succeeded' AS ready,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id) AS queued,
    json_object('id', m.id, 'type', m.type, 'agent', m.data ->> '$.agent', 'outcome', m.data ->> '$.outcome',
      'metadata', m.data -> '$.metadata', 'content', json(${content("m")})) AS message
  FROM session_v2 s JOIN session_message m ON m.session_id = s.id
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.directory = ?2 AND (s.agent IS NULL OR s.agent = 'collab')
    AND s.time_archived IS NULL AND s.revert IS NULL
    AND json_extract(s.metadata, '$.closed') IS NULL AND json_extract(s.metadata, '$.park') IS NULL
    AND json_extract(s.metadata, '$.automation') IS NULL
    AND m.seq >= (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?3)
  ORDER BY m.seq`;

export function awaiting(
  sessionID: string,
  busy: DateTime.Utc | number | undefined,
  messages: readonly Message[],
  flow: Flow | undefined,
) {
  const entry = pending.get(sessionID);
  if (!entry || !busy || !isDeepStrictEqual(entry.before, flow)) return;
  const state = trace(entry, messages, typeof busy === "number" ? busy : DateTime.toEpochMillis(busy));
  if (state && !state.idle) return state.mailed ? "mail" : "proposal";
}

function snapshot(file: string, entry: Entry) {
  const { sessionID } = entry.context;
  if (pending.get(sessionID) !== entry) return;
  type Row = { busy: number; at: number; compacting: number; ready: number; queued: number; message: string };
  return opened(file, (db) => {
    const rows = db.query<Row, [string, string, string]>(history).all(sessionID, entry.directory, entry.fenceID);
    if (!rows.length) return;
    const { busy, at, compacting, ready, queued } = rows[0];
    if (compacting) return;
    if (queued) {
      type Item = { id: string; type: string; metadata: string };
      const inbox = db
        .query<Item, [string]>(
          "SELECT id, type, payload -> '$.metadata' AS metadata FROM session_inbox WHERE session_id = ?",
        )
        .all(sessionID);
      if (inbox.some((item) => item.type !== "synthetic" || !routine(sessionID, item.id, JSON.parse(item.metadata))))
        return;
      return { idle: undefined, at };
    }
    const state = trace(
      entry,
      rows.map(({ message }) => JSON.parse(message)),
      busy,
    );
    if (!state) return;
    if (ready && state.idle) return { idle: state.idle, at };
    if (!ready && state.mailed && (!state.idle || at >= busy)) return { idle: undefined, at };
  });
}

function proposed(message: Message) {
  return (
    message.type === "assistant" &&
    (message.content?.some((part) => {
      if (part.type !== "tool" || part.name !== "workflow") return false;
      const meta = part.state?.metadata;
      if (typeof meta === "object" && meta !== null && "handoff" in meta && meta.handoff === "workflow") return true;
      const input = part.state?.input;
      return typeof input === "object" && input !== null && "propose" in input && input.propose === true;
    }) ??
      false)
  );
}

function notSuperseded(file: string, entry: Entry) {
  const { sessionID } = entry.context;
  const active = pending.get(sessionID);
  if (active && active !== entry) return false;
  return opened(file, (db) => {
    const rows = db
      .query<{ message: string }, [string, string, string]>(history)
      .all(sessionID, entry.directory, entry.fenceID);
    if (!rows.length) return false;
    const inbox = db
      .query<{ type: string }, [string]>("SELECT type FROM session_inbox WHERE session_id = ?")
      .all(sessionID);
    if (inbox.some((item) => item.type === "user")) return false;
    const messages: Message[] = rows.map(({ message }) => JSON.parse(message));
    const call = submitted(entry, messages);
    if (call === undefined) return false;
    return !messages
      .slice(call + 1)
      .some((message) => message.type === "user" || message.type === "location-switched" || proposed(message));
  });
}

const check = Effect.fn("workflow.check")(function* (ctx: Plugin.Context, workflow: Proposal) {
  if (!workflow.seats.length) return;
  const [{ data: models }, { data: agents }] = yield* Effect.all([
    ctx.model.list({ types: ["chat"] }),
    ctx.agent.list(),
  ]);
  const listed = models.filter(({ status }) => status !== "deprecated");
  for (const { n, provider_id: providerID, model_id: id, variant } of workflow.seats) {
    const row = workflow.card.steps.find((step) => step.n === n)!;
    const name = `${row.owner}/${row.scope}`;
    if (!agents.some((agent) => agent.id === name && agent.mode !== "primary" && !agent.hidden))
      return yield* new Tool.Error({ message: `Step ${n}: ${name} is not an available subagent.` });
    const why = unavailable(listed, { providerID, id, variant });
    if (why) return yield* new Tool.Error({ message: `Step ${n}: ${why}. Revise the fence and propose again.` });
  }
});

function drop(entry: Entry, reason: Withdraw) {
  const { sessionID } = entry.context;
  if (pending.get(sessionID) !== entry) return;
  entry.withdrawn ??= reason;
  pending.delete(sessionID);
  entry.owner.delete(entry);
  Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "withdrawn", reason }));
  entry.ready.openUnsafe();
}

const GONE_EVENTS = new Set(["session.archived", "session.moved", "session.deleted", "session.revert.staged"]);

function onEvent(entry: Entry, event: { readonly type: string; readonly created: number; readonly data: any }) {
  if (event.type === "session.agent.selected") {
    if (event.data.agent !== entry.context.agent) drop(entry, "gone");
    return;
  }
  if (event.type === "session.inbox.enqueued") {
    const { sessionID, inboxID, item } = event.data;
    if (item.type === "synthetic" && routine(sessionID, inboxID, item.payload.metadata)) return;
    return drop(entry, item.type === "user" ? "user" : "interrupted");
  }
  if (GONE_EVENTS.has(event.type)) return drop(entry, "gone");
  if (event.type !== "form.replied" && event.type !== "form.cancelled") return drop(entry, "interrupted");
  if (!entry.open || entry.workflow.id !== event.data.id) return;
  if (event.type === "form.cancelled") {
    Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "cancelled" }));
    entry.ready.openUnsafe();
    return;
  }
  Deferred.doneUnsafe(
    entry.signal,
    Effect.succeed({ kind: "reply", answer: structuredClone(event.data.answer), at: event.created }),
  );
}

function sameLocation(
  ctx: Plugin.Context,
  loc: { readonly directory: string; readonly workspaceID?: string } | undefined,
) {
  const here = (ctx as { location?: { readonly directory: string; readonly workspaceID?: string } }).location;
  if (!loc || !here) return true;
  return loc.directory === here.directory && (loc.workspaceID ?? undefined) === (here.workspaceID ?? undefined);
}

const watch = Effect.fn("workflow.watch")(function* (ctx: Plugin.Context, owned: Set<Entry>, onShutdown: () => void) {
  yield* ctx.event
    .subscribe({
      types: [
        "form.replied",
        "form.cancelled",
        "location.shutdown",
        "session.agent.selected",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.inbox.enqueued",
        "session.inbox.cancelled",
        "session.compaction.started",
        "session.revert.staged",
        "session.archived",
        "session.moved",
        "session.deleted",
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "location.shutdown") {
            if (sameLocation(ctx, event.location)) onShutdown();
            return;
          }
          const entry = pending.get(event.data.sessionID);
          if (entry && entry.owner === owned) onEvent(entry, event);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
});

const formState = (api: Forms, ref: { sessionID: string; formID: Form.ID }) =>
  api.get(ref).pipe(
    Effect.repeat({
      while: (detail) => detail.state.status === "pending",
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
  );

const recorded = Effect.fn("workflow.recorded")(function* (
  ctx: Plugin.Context,
  api: Forms,
  info: Form.Info,
  answer: Form.Answer,
) {
  const { sessionID, id: formID } = info;
  if (ineligible(yield* ctx.session.get({ sessionID: Session.ID.make(sessionID) }))) return false;
  const { state, ...stored } = yield* formState(api, { sessionID, formID });
  return state.status === "answered" && isDeepStrictEqual(answer, state.answer) && isDeepStrictEqual(info, stored);
});

const notify = (ctx: Plugin.Context, { context, workflow }: Entry, note: Note) =>
  ctx.session.synthetic({
    sessionID: context.sessionID,
    description: note.description,
    text: note.text,
    metadata: { source: "workflow", state: note.state, formID: workflow.id, callID: context.id },
    ...(note.resume === false ? { resume: false } : {}),
  });

const settleRun = Effect.fn("workflow.settle")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  { idle, confirm }: Selection,
  { file, edit, started }: Run,
) {
  const { context, workflow, before, after } = entry;
  const { sessionID } = context;
  const failure = yield* check(ctx, workflow).pipe(
    Effect.as(undefined),
    Effect.catch((error) =>
      Effect.succeed(error instanceof Tool.Error ? error.message : "Could not verify the approved agents and models."),
    ),
  );
  let result: "accepted" | "changed" | "stale" | "invalid" | undefined;
  const committed = yield* Effect.tryPromise(() =>
    edit(sessionID, async (base) => {
      if (!(await confirm())) {
        result = "invalid";
        return base;
      }
      if (!isDeepStrictEqual(base, before)) {
        result = "stale";
        return base;
      }
      const current = snapshot(file, entry);
      if (!current) {
        result = "stale";
        return base;
      }
      if (current.idle !== idle) {
        result = "changed";
        return base;
      }
      drop(entry, "settled");
      result = "accepted";
      return failure ? base : after;
    }),
  ).pipe(
    Effect.as(true),
    Effect.catch((error) => Effect.logError("workflow: settlement failed", error).pipe(Effect.as(false))),
  );
  if (result !== "accepted") return result;
  if (!committed)
    return yield* notify(
      ctx,
      entry,
      blockedNote("Could not save this revision. Check workflow({}) before continuing."),
    );
  if (failure) return yield* notify(ctx, entry, blockedNote(failure));
  const text = yield* Effect.tryPromise(() => started(sessionID, before, after)).pipe(
    Effect.orElseSucceed(
      () => `The user approved workflow rev ${after.rev}. Check workflow({}) for status before continuing.`,
    ),
  );
  yield* notify(ctx, entry, { state: "approved", description: `Approved workflow rev ${after.rev}`, text });
  return "accepted" as const;
});

const onCancelled = Effect.fn("workflow.cancelled")(function* (
  entry: Entry,
  open: { readonly api: Forms; readonly info: Form.Info },
  isShutdown: () => boolean,
) {
  const { sessionID } = entry.context;
  const detail = yield* formState(open.api, { sessionID, formID: open.info.id }).pipe(Effect.option);
  if (Option.isNone(detail)) return;
  const { state: formDetail, ...stored } = detail.value;
  if (formDetail.status !== "cancelled" || !isDeepStrictEqual(open.info, stored)) return;
  if (formDetail.message !== undefined) {
    drop(entry, "settled");
    return { note: withdrawnNote(formDetail.message), wait: true } as const;
  }
  yield* Effect.sleep("10 millis");
  if (isShutdown() || (entry.withdrawn && entry.withdrawn !== "interrupted")) return;
  drop(entry, "settled");
  return { note: dismissedNote(), wait: true } as const;
});

const onChoice = Effect.fn("workflow.choice")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  reply: { readonly api: Forms; readonly info: Form.Info; readonly answer: Form.Answer },
  choice: Exclude<Decision, { readonly kind: "run" }>,
) {
  const verified = yield* recorded(ctx, reply.api, reply.info, reply.answer).pipe(Effect.orElseSucceed(() => false));
  if (!verified) return;
  drop(entry, "settled");
  return { note: choiceNote(choice), wait: true } as const;
});

const onRun = Effect.fn("workflow.run")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  reply: { readonly api: Forms; readonly info: Form.Info; readonly answer: Form.Answer },
  run: Run,
) {
  const promise = Effect.runPromiseWith(yield* Effect.context());
  const confirm = () => promise(recorded(ctx, reply.api, reply.info, reply.answer));
  const stale = {
    note: blockedNote(
      "the session or stored workflow changed before Run this version could settle (not user dismissal).",
    ),
    wait: true,
  } as const;
  while (true) {
    entry.ready.closeUnsafe();
    const current = snapshot(run.file, entry);
    if (!current) {
      if (entry.withdrawn && entry.withdrawn !== "interrupted") return;
      if (!(yield* Effect.tryPromise(confirm).pipe(Effect.orElseSucceed(() => false)))) return;
      return stale;
    }
    if (!current.idle) {
      yield* entry.ready.await;
      continue;
    }
    const outcome = yield* settleRun(ctx, entry, { idle: current.idle, confirm }, run);
    if (outcome === "changed") continue;
    if (outcome === "stale") return stale;
    return;
  }
});

const deliver = Effect.fn("workflow.deliver")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  run: Run,
  pendingNote: Delivery,
) {
  const { sessionID } = entry.context;
  if (pendingNote.wait) yield* ctx.session.wait({ sessionID }).pipe(Effect.ignore);
  if (run.isShutdown()) return;
  const session = yield* ctx.session.get({ sessionID }).pipe(Effect.option);
  if (Option.isNone(session) || ineligible(session.value) || session.value.location.directory !== entry.directory)
    return;
  if (run.isShutdown() || !notSuperseded(run.file, entry)) return;
  yield* notify(ctx, entry, pendingNote.note).pipe(Effect.ignore);
});

const review = Effect.fn("workflow.review")(function* (ctx: Plugin.Context, entry: Entry, api: Forms, run: Run) {
  const { file, isShutdown } = run;
  const { context, workflow, input } = entry;
  const { sessionID } = context;
  yield* ctx.session.wait({ sessionID });
  if (isShutdown()) return drop(entry, "shutdown");
  if (ineligible(yield* ctx.session.get({ sessionID }))) return drop(entry, "gone");
  const state = snapshot(file, entry);
  if (!state) return drop(entry, notSuperseded(file, entry) ? "interrupted" : "gone");
  if (!state.idle) return;
  if (entry.open) {
    entry.ready.openUnsafe();
    return;
  }
  entry.open = true;
  const info = form(context, workflow, input.ready === true);
  const ref = { sessionID, formID: info.id };
  const pendingNote: Delivery | undefined = yield* Effect.acquireUseRelease(
    api.create(structuredClone(info)),
    (created) =>
      Effect.gen(function* () {
        if (!isDeepStrictEqual(info, created) || !snapshot(file, entry)) return;
        const signal = yield* Deferred.await(entry.signal);
        if (signal.kind === "withdrawn")
          return signal.reason === "interrupted" ? ({ note: withdrawnNote(), wait: false } as const) : undefined;
        if (signal.kind === "cancelled") return yield* onCancelled(entry, { api, info }, isShutdown);
        if (signal.at < state.at) return;
        const choice = decision(entry.workflow, signal.answer);
        if (!choice) return;
        if (choice.kind !== "run") return yield* onChoice(ctx, entry, { api, info, answer: signal.answer }, choice);
        return yield* onRun(ctx, entry, { api, info, answer: signal.answer }, run);
      }),
    () => api.cancel(ref).pipe(Effect.ignore),
  ).pipe(Effect.ensuring(Effect.sync(() => drop(entry, "settled"))));
  if (pendingNote) yield* deliver(ctx, entry, run, pendingNote);
});

export const consent = Effect.fn("workflow.consent")(function* (ctx: Plugin.Context, edit: Edit, started: Started) {
  if (!forms(ctx.session)) return yield* Effect.die(new Error("Workflow requires session forms."));
  const api = ctx.session.form;
  const scope = yield* Scope.Scope;
  const owned = new Set<Entry>();
  let shutdown = false;
  const run: Run = { file: located(ctx.app.channel), edit, started, isShutdown: () => shutdown };
  const close = () => {
    shutdown = true;
    for (const entry of owned) drop(entry, "shutdown");
  };
  yield* Effect.addFinalizer(() => Effect.sync(close));
  yield* watch(ctx, owned, close);

  yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
    Effect.gen(function* () {
      const entry = pending.get(sessionID);
      if (!entry || entry.owner !== owned) return;
      yield* review(ctx, entry, api, run).pipe(
        Effect.catchCause((cause) => {
          drop(entry, "gone");
          return Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("workflow: review failed", { sessionID, cause });
        }),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }),
  );

  return (context: Tool.Context, input: Propose) =>
    Effect.gen(function* () {
      const { sessionID } = context;
      const session = yield* ctx.session.get({ sessionID });
      if (
        context.agent !== "collab" ||
        ineligible(session) ||
        !session.time.busy ||
        (session.time.idle && DateTime.toEpochMillis(session.time.idle) >= DateTime.toEpochMillis(session.time.busy))
      )
        return yield* new Tool.Error({ message: "Only a running top-level Collab can propose a workflow." });
      const busy = DateTime.toEpochMillis(session.time.busy);
      const messages = yield* ctx.session.context({ sessionID });
      const signal = yield* Deferred.make<Signal>();
      const ready = input.ready === true;
      const entry = yield* Effect.promise(async () => {
        let queued!: Entry;
        await edit(sessionID, (before) => {
          const prior = pending.get(sessionID);
          const { source, fenceID } = latest(messages, prior);
          if (prior) drop(prior, "replaced");
          queued = {
            ...offer(structuredClone(before), source),
            busy,
            context,
            directory: session.location.directory,
            fenceID,
            input,
            signal,
            ready: Latch.makeUnsafe(),
            open: false,
            owner: owned,
          };
          pending.set(sessionID, queued);
          owned.add(queued);
          return before;
        });
        return queued;
      });
      yield* check(ctx, entry.workflow).pipe(Effect.onError(() => Effect.sync(() => drop(entry, "gone"))));
      return {
        content: `Queued Workflow review with ${ready ? "Run this version" : "Double-check"} recommended. End the turn now. Nothing starts until the user selects Run this version. Do not ask a separate question or repeat the fence.`,
        metadata: { handoff: "workflow", workflow: structuredClone(entry.workflow) },
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(new Tool.Error({ message: String(Cause.squash(cause)) })),
      ),
    );
});
