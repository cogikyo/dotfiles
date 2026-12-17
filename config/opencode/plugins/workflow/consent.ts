import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Schedule, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { unavailable } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { decision, form, latest, offer } from "./offer.ts";
import type { Proposal } from "./rpc.ts";
import type { Flow } from "./state.ts";

type Forms = SessionApi<unknown>["form"];
type Edit = (root: string, change: (before: Flow | undefined) => Flow | undefined) => Promise<unknown>;
type Started = (top: string, before: Flow | undefined, after: Flow) => Promise<string>;
type Entry = ReturnType<typeof offer> & {
  context: Tool.Context;
  owner: Set<Entry>;
  busy: number;
  signal: Deferred.Deferred<Form.Answer | undefined>;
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
}

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const completed = `
  SELECT p.value AS part FROM session_v2 s JOIN session_message m ON m.session_id = s.id,
    json_each(${content("m")}) p
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.time_busy = ?2
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
    AND s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL
    AND m.id = ?3 AND m.type = 'assistant' AND json_extract(p.value, '$.id') = ?4
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id)
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND i.type NOT IN ('assistant', 'idle', 'model-switched')
      AND NOT (i.type = 'agent-switched' AND json_extract(i.data, '$.agent') IS 'collab')
      AND NOT (i.type = 'system' AND json_extract(i.data, '$.metadata.notice') IS 'instructions'))
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.seq >= m.seq AND i.type = 'assistant'
        AND json_extract(t.value, '$.type') = 'tool' AND (i.seq > m.seq OR t.key != p.key))`;

type Call = {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly executed?: boolean;
  readonly state?: { readonly status: string; readonly input?: unknown; readonly metadata?: unknown };
};

function matches(entry: Entry, part: Call) {
  const metadata = { handoff: "workflow", workflow: entry.workflow };
  return (
    part.type === "tool" &&
    part.name === "workflow" &&
    !part.executed &&
    part.id === entry.context.id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, { propose: true }) &&
    (isDeepStrictEqual(part.state.metadata, metadata) ||
      isDeepStrictEqual(part.state.metadata, { ...metadata, truncated: false }))
  );
}

export function awaiting(
  sessionID: string,
  busy: DateTime.Utc | number | undefined,
  messageID: string,
  part: Call,
  flow: Flow | undefined,
) {
  const entry = pending.get(sessionID);
  return (
    !!entry &&
    !!busy &&
    entry.busy === (typeof busy === "number" ? busy : DateTime.toEpochMillis(busy)) &&
    entry.context.messageID === messageID &&
    isDeepStrictEqual(entry.before, flow) &&
    matches(entry, part)
  );
}

function valid(file: string, entry: Entry) {
  const { sessionID, messageID, id } = entry.context;
  if (pending.get(sessionID) !== entry) return false;
  const rows = opened(file, (db) =>
    db.query<{ part: string }, [string, number, string, string]>(completed).all(sessionID, entry.busy, messageID, id),
  );
  return rows.length === 1 && matches(entry, JSON.parse(rows[0].part));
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
        "session.execution.started",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.inbox.enqueued",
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
          if (event.type !== "form.replied" && event.type !== "form.cancelled") return drop(entry);
          if (entry.open && entry.workflow.id === event.data.id)
            Deferred.doneUnsafe(
              entry.signal,
              Effect.succeed(event.type === "form.replied" ? structuredClone(event.data.answer) : undefined),
            );
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
});

const reply = Effect.fn("workflow.reply")(function* (api: Forms, entry: Entry, info: Form.Info) {
  const { sessionID, id: formID } = info;
  const answer = yield* Deferred.await(entry.signal);
  if (!answer || pending.get(sessionID) !== entry) return;
  const { state, ...stored } = yield* api.get({ sessionID, formID }).pipe(
    Effect.repeat({
      while: (detail) => detail.state.status === "pending",
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
  );
  if (state.status !== "answered" || !isDeepStrictEqual(answer, state.answer) || !isDeepStrictEqual(info, stored))
    return;
  return decision(entry.workflow, answer);
});

const settle = Effect.fn("workflow.settle")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  choice: NonNullable<ReturnType<typeof decision>>,
  { file, edit, started }: { file: string; edit: Edit; started: Started },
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
  if (ineligible(yield* ctx.session.get({ sessionID }))) return;
  let accepted = false;
  const committed = yield* Effect.tryPromise(() =>
    edit(sessionID, (base) => {
      if (!isDeepStrictEqual(base, before) || !valid(file, entry)) return base;
      drop(entry);
      accepted = true;
      return choice === "run" && !failure ? after : base;
    }),
  ).pipe(
    Effect.as(true),
    Effect.catch((error) => Effect.logError("workflow: settlement failed", error).pipe(Effect.as(false))),
  );
  if (!accepted) return;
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

export const consent = Effect.fn("workflow.consent")(function* (ctx: Plugin.Context, edit: Edit, started: Started) {
  if (!forms(ctx.session)) return yield* Effect.die(new Error("Workflow requires session forms."));
  const api = ctx.session.form;
  const scope = yield* Scope.Scope;
  const file = located(ctx.app.channel);
  const owned = new Set<Entry>();
  yield* Effect.addFinalizer(() => Effect.sync(() => owned.forEach(drop)));
  yield* watch(ctx, owned);

  const review = Effect.fn("workflow.review")(function* (entry: Entry) {
    const { context, workflow } = entry;
    const { sessionID } = context;
    yield* ctx.session.wait({ sessionID });
    if (!valid(file, entry) || ineligible(yield* ctx.session.get({ sessionID }))) return;
    const info = form(context, workflow);
    const ref = { sessionID, formID: info.id };
    yield* Effect.acquireUseRelease(
      api.create(structuredClone(info)),
      (created) =>
        Effect.gen(function* () {
          if (!isDeepStrictEqual(info, created) || !valid(file, entry)) return;
          const choice = yield* reply(api, entry, info);
          if (!choice) return;
          yield* settle(ctx, entry, choice, { file, edit, started });
        }),
      () => api.cancel(ref).pipe(Effect.ignore),
    );
  });

  yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
    Effect.gen(function* () {
      const entry = pending.get(sessionID);
      if (!entry || entry.owner !== owned || entry.open) return;
      entry.open = true;
      yield* review(entry).pipe(
        Effect.ensuring(Effect.sync(() => drop(entry))),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("workflow: review failed", { sessionID, cause }),
        ),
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
      const source = latest(yield* ctx.session.context({ sessionID }));
      const signal = yield* Deferred.make<Form.Answer | undefined>();
      const entry = yield* Effect.promise(async () => {
        let queued!: Entry;
        await edit(sessionID, (before) => {
          if (pending.has(sessionID)) throw new Error("A workflow is already pending.");
          queued = { ...offer(structuredClone(before), source), busy, context, signal, open: false, owner: owned };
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
