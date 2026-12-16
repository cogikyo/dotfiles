import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Schedule, Scope, Stream } from "effect";
import { located } from "../mail/store.ts";
import { choice, type Choice, form, Input } from "./offer.ts";
import { resources, track } from "./resources.ts";
import { binding, type Offer, settle } from "./settle.ts";
import { ineligible, members, valid } from "./state.ts";

type Forms = SessionApi<unknown>["form"];
type Entry = Offer & { open?: { formID: Form.ID; signal: Deferred.Deferred<Choice> } };
type Pending = Map<string, Entry>;

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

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
    const tree = members(file, sessionID, busy);
    if (!tree.some((member) => member.id === sessionID && member.busy === busy) || tree.some((member) => member.active))
      return yield* new Tool.Error({
        message: "Done must wait. Finish active jobs and lanes and handle pending input first.",
      });
    const { candidates, notes } = yield* resources(ctx, sessionID, tree);
    if (pending.has(sessionID)) return yield* new Tool.Error({ message: "Done is already pending." });
    pending.set(sessionID, { context, input, busy, binding: attached, tree, candidates });
    const content = ["Queued. Write your final reply and end the turn.", ...notes].join("\n");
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
        } else pending.delete(sessionID);
        if (!entry.open) return Effect.void;
        return Deferred.succeed(entry.open.signal, event.type === "form.replied" ? choice(event.data.answer) : "keep");
      }),
      Effect.forkScoped({ startImmediately: true }),
    );

const open = Effect.fn("done.open")(function* (
  ctx: Plugin.Context,
  file: string,
  pending: Pending,
  { entry, background }: { entry: Entry; background: boolean },
) {
  const { sessionID } = entry.context;
  const current = () => pending.get(sessionID) === entry;
  if (!forms(ctx.session) || !current() || entry.open || !valid(file, entry.context, entry.busy, false)) return;
  const api = ctx.session.form;
  const info = form(entry.context, entry.input);
  const ref = { sessionID, formID: info.id };
  const signal = yield* Deferred.make<Choice>();
  entry.open = { formID: info.id, signal };
  const stopped = (text: string) =>
    Effect.gen(function* () {
      yield* ctx.session.wait({ sessionID });
      if (!current() || !valid(file, entry.context, entry.busy, true)) return;
      yield* ctx.session.synthetic({
        sessionID,
        text,
        description: text,
        resume: false,
        metadata: { source: "done", state: "withdrawn", formID: info.id, callID: entry.context.id },
      });
    });
  if (background || members(file, sessionID, entry.busy).some((member) => member.active))
    return yield* stopped("Done withheld: work or input is pending. Finish it before offering again.");
  const session = yield* ctx.session.get({ sessionID });
  if (!current()) return;
  if (ineligible(session)) return yield* stopped("Done withheld: session status changed.");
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
        const { state } = yield* api.get(ref).pipe(
          Effect.repeat({
            while: (detail) => detail.state.status === "pending",
            times: 3,
            schedule: Schedule.spaced("10 millis"),
          }),
        );
        if (state.status === "pending")
          return yield* stopped("Done could not confirm the answer. The session stays open.");
        settled = true;
        const confirmed = state.status === "answered" && choice(state.answer) === selected;
        const result = settle({ ctx, file, offer: entry, current }, info.id, confirmed ? selected : "keep");
        yield* confirmed && selected !== "keep" && selected !== "recheck" ? Effect.uninterruptible(result) : result;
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
      yield* Effect.addFinalizer(() => Effect.sync(() => pending.clear()));
      yield* watch(ctx, pending);
      yield* track(ctx);
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "done",
          description:
            "Offer Finished after reviewing commits, worktrees and scratch. Only Double-check wakes the model.",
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
