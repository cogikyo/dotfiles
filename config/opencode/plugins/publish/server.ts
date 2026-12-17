import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Option, Schedule, Schema, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { located, opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { decide, form, Input, note } from "./offer.ts";

type Forms = SessionApi<unknown>["form"];
type Entry = {
  context: Tool.Context;
  input: Input;
  busy: number;
  signal: Deferred.Deferred<Form.Answer | undefined>;
  owner: Set<Entry>;
  open: boolean;
  formID?: Form.ID;
};
type Run = { ctx: Plugin.Context; api: Forms; file: string; owned: Set<Entry> };

const OFFERS = Symbol.for("opencode.publish.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry> };
const offers = (host[OFFERS] ??= new Map());

const description = [
  "Ask the user to approve a push, deploy or post that needs their yes, such as a sensitive-repo push, a preview or production deploy, or an issue or PR comment.",
  "Give each effect's exact target and content; the user approves, holds or asks for changes to each one separately.",
  "Call it alone and end the turn. Approval covers that exact effect once; any change needs a new call.",
  "It runs nothing itself.",
].join(" ");

const QUEUED =
  "Queued Publish review. End the turn now. Nothing is approved until the user answers each effect. Do not ask a separate question or repeat the effects.";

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
      AND i.type NOT IN ('assistant', 'idle'))
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.seq >= m.seq AND i.type = 'assistant'
        AND json_extract(t.value, '$.type') = 'tool' AND (i.seq > m.seq OR t.key != p.key))`;

type Call = {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly state?: { readonly status: string; readonly input?: unknown; readonly metadata?: unknown };
};

const strict = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

function matches(entry: Entry, part: Call) {
  return (
    part.type === "tool" &&
    part.name === "publish" &&
    part.id === entry.context.id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, entry.input) &&
    (isDeepStrictEqual(part.state.metadata, { handoff: "publish" }) ||
      isDeepStrictEqual(part.state.metadata, { handoff: "publish", truncated: false }))
  );
}

export function awaiting(sessionID: string, busy: DateTime.Utc | number | undefined, messageID: string, part: Call) {
  const entry = offers.get(sessionID);
  return (
    !!entry &&
    !!busy &&
    entry.busy === (typeof busy === "number" ? busy : DateTime.toEpochMillis(busy)) &&
    entry.context.messageID === messageID &&
    matches(entry, part)
  );
}

function drop(entry: Entry) {
  const { sessionID } = entry.context;
  if (offers.get(sessionID) !== entry) return;
  offers.delete(sessionID);
  entry.owner.delete(entry);
  Deferred.doneUnsafe(entry.signal, Effect.succeed(undefined));
}

function valid({ file }: Run, entry: Entry) {
  const { sessionID, messageID, id } = entry.context;
  if (offers.get(sessionID) !== entry) return false;
  const rows = opened(file, (db) =>
    db.query<{ part: string }, [string, number, string, string]>(completed).all(sessionID, entry.busy, messageID, id),
  );
  return rows.length === 1 && matches(entry, JSON.parse(rows[0].part));
}

const watch = (run: Run) =>
  run.ctx.event
    .subscribe({
      types: [
        "form.replied",
        "form.cancelled",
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
          const entry = offers.get(event.data.sessionID);
          if (!entry || entry.owner !== run.owned) return;
          if (event.type !== "form.replied" && event.type !== "form.cancelled") return drop(entry);
          if (entry.formID === event.data.id)
            Deferred.doneUnsafe(
              entry.signal,
              Effect.succeed(event.type === "form.replied" ? structuredClone(event.data.answer) : undefined),
            );
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

const settle = Effect.fn("publish.settle")(function* (run: Run, entry: Entry, info: Form.Info) {
  const { ctx, api } = run;
  const { sessionID, id: callID } = entry.context;
  const answer = yield* Deferred.await(entry.signal);
  if (!answer || offers.get(sessionID) !== entry) return;
  const { state, ...stored } = yield* api.get({ sessionID, formID: info.id }).pipe(
    Effect.repeat({
      while: (detail) => detail.state.status === "pending",
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
  );
  const session = yield* ctx.session.get({ sessionID });
  if (state.status !== "answered" || !isDeepStrictEqual(answer, state.answer) || !isDeepStrictEqual(info, stored))
    return yield* Effect.logWarning("publish: reply disagrees with stored form", { sessionID, formID: info.id });
  const decisions = decide(entry.input, info.id, answer);
  if (ineligible(session) || !valid(run, entry)) return;
  drop(entry);
  const metadata = { source: "publish", formID: info.id, callID };
  if (!decisions)
    return yield* ctx.session.synthetic({
      sessionID,
      description: "Publish not approved: incomplete answer",
      text: "Publish not approved: the answer did not decide every effect. Nothing ran. Offer again only if the user still wants it.",
      resume: false,
      metadata: { ...metadata, state: "rejected" },
    });
  const { decisions: kinds, ...result } = note(entry.input, decisions, info.id);
  yield* ctx.session.synthetic({
    sessionID,
    ...result,
    metadata: { ...metadata, state: "answered", decisions: kinds },
  });
});

const review = Effect.fn("publish.review")(function* (run: Run, entry: Entry) {
  const { ctx, api } = run;
  const { sessionID } = entry.context;
  yield* ctx.session.wait({ sessionID });
  const session = yield* ctx.session.get({ sessionID });
  if (ineligible(session) || !valid(run, entry)) return;
  const info = form(entry.context, entry.input);
  entry.formID = info.id;
  yield* Effect.acquireUseRelease(
    api.create(structuredClone(info)),
    (created) => (isDeepStrictEqual(info, created) && valid(run, entry) ? settle(run, entry, info) : Effect.void),
    () => api.cancel({ sessionID, formID: info.id }).pipe(Effect.ignore),
  );
});

const queue = (run: Run) =>
  Effect.fn("publish.queue")(function* (input: Input, context: Tool.Context) {
    const { sessionID } = context;
    const session = yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie);
    const { busy, idle } = session.time;
    if (
      context.agent !== "collab" ||
      ineligible(session) ||
      !busy ||
      (idle && DateTime.toEpochMillis(idle) >= DateTime.toEpochMillis(busy))
    )
      return yield* new Tool.Error({ message: "Only a running top-level Collab can offer Publish." });
    if (offers.has(sessionID)) return yield* new Tool.Error({ message: "A Publish offer is already pending." });
    const signal = yield* Deferred.make<Form.Answer | undefined>();
    const entry: Entry = { context, input, busy: DateTime.toEpochMillis(busy), signal, owner: run.owned, open: false };
    offers.set(sessionID, entry);
    run.owned.add(entry);
    return { content: QUEUED, metadata: { handoff: "publish" } };
  });

export default Plugin.define({
  id: "publish",
  effect: (ctx) =>
    Effect.gen(function* () {
      if (!forms(ctx.session)) return yield* Effect.die(new Error("Publish requires session forms."));
      const run: Run = { ctx, api: ctx.session.form, file: located(ctx.app.channel), owned: new Set() };
      const scope = yield* Scope.Scope;
      yield* Effect.addFinalizer(() => Effect.sync(() => run.owned.forEach(drop)));
      yield* watch(run);
      yield* ctx.tool.hook("execute.before", ({ tool, input }) =>
        tool !== "publish" || !Schema.is(Input)(input) || Option.isSome(strict(input))
          ? Effect.void
          : new Tool.Error({
              message: "Invalid publish input. Pass only effects, each with only type, target and body.",
            }),
      );
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "publish",
          description,
          input: Input,
          options: { codemode: false, permission: "question" },
          execute: queue(run),
        }),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
        Effect.gen(function* () {
          const entry = offers.get(sessionID);
          if (!entry || entry.owner !== run.owned || entry.open) return;
          entry.open = true;
          yield* review(run, entry).pipe(
            Effect.ensuring(Effect.sync(() => drop(entry))),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logError("publish: review failed", { sessionID, cause }),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }),
      );
    }),
});
