import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Latch, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { unavailable } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { decision, form, latest, offer, routine, trace, type Message, type Offer } from "./offer.ts";
import type { Proposal } from "./rpc.ts";
import type { Flow } from "./state.ts";

type Forms = SessionApi<unknown>["form"];
type Edit = (
  root: string,
  change: (before: Flow | undefined) => Flow | undefined | Promise<Flow | undefined>,
) => Promise<unknown>;
type Started = (top: string, before: Flow | undefined, after: Flow) => Promise<string>;
type Run = { file: string; edit: Edit; started: Started };
type Receipt = { answer: Form.Answer; at: number };
type Selection = {
  choice: NonNullable<ReturnType<typeof decision>>;
  idle: string;
  confirm: () => Promise<boolean>;
};
type Entry = Offer & {
  owner: Set<Entry>;
  directory: string;
  signal: Deferred.Deferred<Receipt | undefined>;
  ready: Latch.Latch;
  open: boolean;
};

const OFFERS = Symbol.for("opencode.workflow.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry> };
const pending = (host[OFFERS] ??= new Map());

export function invalidate(root: string) {
  const entry = pending.get(root);
  if (!entry) return;
  pending.delete(root);
  entry.owner.delete(entry);
  Deferred.doneUnsafe(entry.signal, Effect.succeed(undefined));
  entry.ready.openUnsafe();
}

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const history = `
  SELECT s.time_busy AS busy, s.time_idle AS at,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.idle_outcome = 'succeeded' AS ready,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id) AS queued,
    json_object('id', m.id, 'type', m.type, 'agent', m.data ->> '$.agent', 'outcome', m.data ->> '$.outcome',
      'metadata', m.data -> '$.metadata', 'content', json(${content("m")})) AS message
  FROM session_v2 s JOIN session_message m ON m.session_id = s.id
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.directory = ?2 AND (s.agent IS NULL OR s.agent = 'collab')
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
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
  type Row = { busy: number; at: number; ready: number; queued: number; message: string };
  return opened(file, (db) => {
    const rows = db.query<Row, [string, string, string]>(history).all(sessionID, entry.directory, entry.fenceID);
    if (!rows.length) return;
    const { busy, at, ready, queued } = rows[0];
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

function drop(entry: Entry) {
  const { sessionID } = entry.context;
  if (pending.get(sessionID) === entry) invalidate(sessionID);
}

const watch = Effect.fn("workflow.watch")(function* (ctx: Plugin.Context, owned: Set<Entry>) {
  yield* ctx.event
    .subscribe({
      types: [
        "form.replied",
        "form.cancelled",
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
          const entry = pending.get(event.data.sessionID);
          if (!entry || entry.owner !== owned) return;
          if (event.type === "session.agent.selected" && event.data.agent === entry.context.agent) return;
          if (event.type === "session.inbox.enqueued") {
            const { sessionID, inboxID, item } = event.data;
            if (item.type === "synthetic" && routine(sessionID, inboxID, item.payload.metadata)) return;
          }
          if (event.type !== "form.replied" && event.type !== "form.cancelled") return drop(entry);
          if (!entry.open || entry.workflow.id !== event.data.id) return;
          if (event.type === "form.cancelled") return drop(entry);
          Deferred.doneUnsafe(
            entry.signal,
            Effect.succeed({ answer: structuredClone(event.data.answer), at: event.created }),
          );
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
});

const recorded = Effect.fn("workflow.recorded")(function* (
  ctx: Plugin.Context,
  api: Forms,
  info: Form.Info,
  answer: Form.Answer,
) {
  const { sessionID, id: formID } = info;
  if (ineligible(yield* ctx.session.get({ sessionID: Session.ID.make(sessionID) }))) return false;
  const { state, ...stored } = yield* api.get({ sessionID, formID });
  return state.status === "answered" && isDeepStrictEqual(answer, state.answer) && isDeepStrictEqual(info, stored);
});

const settle = Effect.fn("workflow.settle")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  { choice, idle, confirm }: Selection,
  { file, edit, started }: Run,
) {
  const { context, workflow, before, after } = entry;
  const { sessionID } = context;
  const notify = (state: string, description: string, text: string) =>
    ctx.session.synthetic({
      sessionID,
      description,
      text,
      metadata: { source: "workflow", state, formID: workflow.id, callID: context.id },
    });
  const blocked = (reason: string) =>
    notify(
      "blocked",
      "Workflow not started",
      `Workflow not started: ${reason} Tell the user why. This approval is spent. Show any corrected workflow in full and propose again for a fresh Run this version.`,
    );
  const failure =
    choice === "run"
      ? yield* check(ctx, workflow).pipe(
          Effect.as(undefined),
          Effect.catch((error) =>
            Effect.succeed(
              error instanceof Tool.Error ? error.message : "Could not verify the approved agents and models.",
            ),
          ),
        )
      : undefined;
  let result: "accepted" | "changed" | undefined;
  const committed = yield* Effect.tryPromise(() =>
    edit(sessionID, async (base) => {
      if (!isDeepStrictEqual(base, before) || !(await confirm())) return base;
      const current = snapshot(file, entry);
      if (!current) return base;
      if (current.idle !== idle) {
        result = "changed";
        return base;
      }
      drop(entry);
      result = "accepted";
      return choice === "run" && !failure ? after : base;
    }),
  ).pipe(
    Effect.as(true),
    Effect.catch((error) => Effect.logError("workflow: settlement failed", error).pipe(Effect.as(false))),
  );
  if (result !== "accepted") return result;
  if (!committed) return yield* blocked("Could not save this revision. Check workflow({}) before continuing.");
  if (failure) return yield* blocked(failure);
  if (choice !== "run")
    return yield* notify(
      "revise",
      "Workflow changes requested",
      `The user requested changes, not execution. Explain any unavailable choice to the user. Apply the requested changes, show the full revised fence and call workflow({ propose: true }) again. Wait for a fresh Run this version. Request: ${JSON.stringify(choice)}`,
    );
  const text = yield* Effect.tryPromise(() => started(sessionID, before, after)).pipe(
    Effect.orElseSucceed(
      () => `The user approved workflow rev ${after.rev}. Check workflow({}) for status before continuing.`,
    ),
  );
  yield* notify("approved", `Approved workflow rev ${after.rev}`, text);
});

const review = Effect.fn("workflow.review")(function* (ctx: Plugin.Context, entry: Entry, api: Forms, run: Run) {
  const { file } = run;
  const { context, workflow } = entry;
  const { sessionID } = context;
  yield* ctx.session.wait({ sessionID });
  if (ineligible(yield* ctx.session.get({ sessionID }))) return drop(entry);
  const state = snapshot(file, entry);
  if (!state) return drop(entry);
  if (!state.idle) return;
  if (entry.open) {
    entry.ready.openUnsafe();
    return;
  }
  entry.open = true;
  const info = form(context, workflow);
  const ref = { sessionID, formID: info.id };
  yield* Effect.acquireUseRelease(
    api.create(structuredClone(info)),
    (created) =>
      Effect.gen(function* () {
        if (!isDeepStrictEqual(info, created) || !snapshot(file, entry)) return;
        const receipt = yield* Deferred.await(entry.signal);
        if (!receipt || receipt.at < state.at) return;
        const choice = decision(workflow, receipt.answer);
        if (!choice) return;
        const promise = Effect.runPromiseWith(yield* Effect.context());
        const confirm = () => promise(recorded(ctx, api, info, receipt.answer));
        while (true) {
          entry.ready.closeUnsafe();
          const current = snapshot(file, entry);
          if (!current) return;
          if (!current.idle) {
            yield* entry.ready.await;
            continue;
          }
          const result = yield* settle(ctx, entry, { choice, idle: current.idle, confirm }, run);
          if (result !== "changed") return;
        }
      }),
    () => api.cancel(ref).pipe(Effect.ignore),
  ).pipe(Effect.ensuring(Effect.sync(() => drop(entry))));
});

export const consent = Effect.fn("workflow.consent")(function* (ctx: Plugin.Context, edit: Edit, started: Started) {
  if (!forms(ctx.session)) return yield* Effect.die(new Error("Workflow requires session forms."));
  const api = ctx.session.form;
  const scope = yield* Scope.Scope;
  const file = located(ctx.app.channel);
  const owned = new Set<Entry>();
  yield* Effect.addFinalizer(() => Effect.sync(() => owned.forEach(drop)));
  yield* watch(ctx, owned);

  yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
    Effect.gen(function* () {
      const entry = pending.get(sessionID);
      if (!entry || entry.owner !== owned) return;
      yield* review(ctx, entry, api, { file, edit, started }).pipe(
        Effect.catchCause((cause) => {
          drop(entry);
          return Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("workflow: review failed", { sessionID, cause });
        }),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }),
  );

  return (context: Tool.Context) =>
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
      const signal = yield* Deferred.make<Receipt | undefined>();
      const entry = yield* Effect.promise(async () => {
        let queued!: Entry;
        await edit(sessionID, (before) => {
          const prior = pending.get(sessionID);
          const { source, fenceID } = latest(messages, prior);
          if (prior) drop(prior);
          queued = {
            ...offer(structuredClone(before), source),
            busy,
            context,
            directory: session.location.directory,
            fenceID,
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
      yield* check(ctx, entry.workflow).pipe(Effect.onError(() => Effect.sync(() => drop(entry))));
      return {
        content:
          "Queued Workflow review. End the turn now. Nothing starts until the user selects Run this version. Do not ask a separate question or repeat the fence.",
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
