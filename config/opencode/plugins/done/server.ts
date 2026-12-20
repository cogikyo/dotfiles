import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Option, Schedule, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { atCall, follows, protect } from "../mail/admission.ts";
import { located } from "../mail/store.ts";
import { delivery } from "./delivery.ts";
import { choice, type Choice, closes, form, Input } from "./offer.ts";
import { track } from "./resources.ts";
import { binding, type Offer, settle } from "./settle.ts";
import { cleanupNote, confirmed, ineligible, valid } from "./state.ts";

type Forms = SessionApi<unknown>["form"];
type Entry = Offer & {
  sequence: number;
  release: () => void;
  cleanup: ReturnType<typeof confirmed>;
  open?: { formID: Form.ID; signal: Deferred.Deferred<Choice> };
};
type Pending = Map<string, Entry>;

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const consent = Effect.fn("done.consent")(function* (api: Forms, file: string, context: Tool.Context) {
  const note = cleanupNote(file, context);
  if (!note) return;
  const { sessionID } = context;
  const detail = yield* api.get({ sessionID, formID: note.formID }).pipe(Effect.option);
  if (Option.isSome(detail)) return confirmed(file, sessionID, note, detail.value);
});

const queue = (ctx: Plugin.Context, file: string, pending: Pending) =>
  Effect.fn("done.queue")(function* (input: Input, context: Tool.Context) {
    const { sessionID } = context;
    const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie);
    if (session.parentID || context.agent !== "collab")
      return yield* new Tool.Error({ message: "Only top-level Collab can offer Done." });
    if (ineligible(session)) return yield* new Tool.Error({ message: "Done needs an open, unparked session." });
    if (
      !session.time.busy ||
      (session.time.idle && DateTime.toEpochMillis(session.time.idle) >= DateTime.toEpochMillis(session.time.busy))
    )
      return yield* new Tool.Error({ message: "Done needs a running turn." });
    const busy = DateTime.toEpochMillis(session.time.busy);
    const attached = yield* binding(ctx, sessionID).pipe(
      Effect.mapError(() => new Tool.Error({ message: "Could not check the session's artifact." })),
    );
    const cleanup =
      input.recommend === "closed" && forms(ctx.session) ? yield* consent(ctx.session.form, file, context) : undefined;
    const { tree, plan, notes } = yield* delivery({
      ctx,
      file,
      session,
      busy,
      requestCleanup: input.recommend === "cleanup",
      confirmed: !!cleanup,
    });
    yield* Effect.try({
      try: () => {
        if (pending.has(sessionID)) throw new Error("Done is already pending.");
        pending.set(sessionID, {
          context,
          input,
          busy,
          binding: attached,
          tree,
          plan,
          cleanup,
          sequence: atCall(file, context).sequence,
          release: protect(sessionID),
        });
      },
      catch: (error) => new Tool.Error({ message: error instanceof Error ? error.message : "Done was not offered." }),
    });
    const action = cleanup
      ? "Cleanup confirmed. Queued to close at idle without another offer."
      : "Queued a Finished form.";
    const content = [`${action} Write your final reply and end the turn.`, ...notes].join("\n");
    return { content, metadata: { handoff: "done" } };
  });

const watch = (ctx: Plugin.Context, pending: Pending) =>
  ctx.event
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
      Stream.runForEach((event) => {
        const { sessionID } = event.data;
        const entry = pending.get(sessionID);
        if (!entry) return Effect.void;
        if (event.type === "form.replied" || event.type === "form.cancelled") {
          if (event.data.id !== entry.open?.formID) return Effect.void;
        } else {
          if (!follows(event, entry.sequence)) return Effect.void;
          pending.delete(sessionID);
          if (!entry.open) entry.release();
        }
        if (!entry.open) return Effect.void;
        return Deferred.succeed(entry.open.signal, event.type === "form.replied" ? choice(event.data.answer) : "keep");
      }),
      Effect.forkScoped({ startImmediately: true }),
    );

const withheld = Effect.fn("done.withheld")(function* (
  ctx: Plugin.Context,
  file: string,
  entry: Entry,
  background: boolean,
) {
  if (background) return "Done withheld: work or input is pending. Finish it before offering again.";
  const session = yield* ctx.session.get({ sessionID: entry.context.sessionID });
  if (ineligible(session)) return "Done withheld: session status changed.";
  return yield* delivery(
    {
      ctx,
      file,
      session,
      busy: entry.busy,
      requestCleanup: entry.input.recommend === "cleanup",
      confirmed: !!entry.cleanup,
    },
    entry.plan,
  ).pipe(Effect.match({ onFailure: (error) => error.message, onSuccess: () => undefined }));
});

const open = Effect.fn("done.open")(function* (
  ctx: Plugin.Context,
  file: string,
  pending: Pending,
  { entry, background }: { entry: Entry; background: boolean },
) {
  const { sessionID } = entry.context;
  const current = () => pending.get(sessionID) === entry;
  if (!forms(ctx.session) || !current() || entry.open || !valid(file, entry, false)) return;
  const api = ctx.session.form;
  const info = form(entry.context, entry.input);
  const ref = { sessionID, formID: info.id };
  const signal = yield* Deferred.make<Choice>();
  entry.open = { formID: info.id, signal };
  const stopped = (text: string) =>
    Effect.gen(function* () {
      yield* ctx.session.wait({ sessionID });
      if (!current() || !valid(file, entry, true)) return;
      yield* ctx.session.synthetic({
        sessionID,
        text,
        description: text,
        resume: false,
        metadata: { source: "done", state: "withdrawn", formID: info.id, callID: entry.context.id },
      });
    });
  const blocked = yield* withheld(ctx, file, entry, background);
  if (!current() || !(valid(file, entry, false) || valid(file, entry, true))) return;
  if (blocked) return yield* stopped(blocked);
  const run = { ctx, file, offer: entry, current };
  if (entry.cleanup) {
    yield* ctx.session.wait({ sessionID });
    if (!current() || !valid(file, entry, true)) return;
    const proof = yield* consent(api, file, entry.context);
    if (!current() || !valid(file, entry, true)) return;
    if (isDeepStrictEqual(proof, entry.cleanup)) {
      const { formID, flags } = entry.cleanup;
      return yield* Effect.uninterruptible(settle({ ...run, cleanupFlags: flags }, formID, "closed"));
    }
  }
  let settled = false;
  yield* Effect.acquireUseRelease(
    api
      .create(info)
      .pipe(
        Effect.tapError(() => Effect.interruptible(stopped("Done could not open the form. The session stays open."))),
      ),
    () =>
      Effect.gen(function* () {
        const selected = yield* Deferred.await(signal);
        if (!current()) return;
        yield* ctx.session.wait({ sessionID });
        if (!current()) return;
        const { state, ...stored } = yield* api.get(ref).pipe(
          Effect.repeat({
            while: (detail) => detail.state.status === "pending",
            times: 3,
            schedule: Schedule.spaced("10 millis"),
          }),
        );
        settled = state.status !== "pending";
        if (selected === "keep") return;
        if (!settled) return yield* stopped("Done could not confirm the answer. The session stays open.");
        if (state.status !== "answered" || choice(state.answer) !== selected || !isDeepStrictEqual(info, stored))
          return yield* Effect.logWarning("done: reply disagrees with stored form", ref);
        const result = settle(run, info.id, selected);
        yield* closes(selected) ? Effect.uninterruptible(result) : result;
      }),
    () => (settled ? Effect.void : api.cancel(ref).pipe(Effect.ignore)),
  );
});

export default Plugin.define({
  id: "done",
  effect: (ctx) =>
    Effect.gen(function* () {
      if (!forms(ctx.session)) return yield* Effect.die(new Error("Done requires session forms."));
      const file = located(ctx.app.channel);
      const scope = yield* Scope.Scope;
      const pending: Pending = new Map();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const entry of pending.values()) entry.release();
          pending.clear();
        }),
      );
      yield* watch(ctx, pending);
      yield* track(ctx);
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "done",
          description:
            "Offer Finished after reviewing commits, worktrees and scratch. Cleanup, Double-check and Retro resume work. Use issues to suggest a retro. After Cleanup, recommend closed in the same turn to close without another offer.",
          input: Input,
          options: { codemode: false, permission: "question" },
          execute: queue(ctx, file, pending),
        }),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) =>
        Effect.gen(function* () {
          const entry = pending.get(sessionID);
          if (!entry || entry.open) return;
          yield* open(ctx, file, pending, { entry, background: background.length > 0 }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (pending.get(sessionID) === entry) pending.delete(sessionID);
                entry.release();
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logError("done: form failed", { sessionID, cause }),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }),
      );
    }),
});
