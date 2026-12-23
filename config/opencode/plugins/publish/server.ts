import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Exit, Option, Schema, Scope, Stream } from "effect";
import { ineligible } from "../done/state.ts";
import { end } from "../guard/push.ts";
import { candidates } from "../guard/release.ts";
import { atCall, follows } from "../mail/admission.ts";
import { located } from "../mail/store.ts";
import { check } from "./check.ts";
import { lostJob, strict } from "./history.ts";
import { ledger } from "./ledger.ts";
import { guidance, Input, instructions, Offer } from "./offer.ts";
import { current, type Entry, invalidate, offers, registerOffer, reply, type Run } from "./pending.ts";
import { adopt, here, recover } from "./restore.ts";
import { detach, finish, idle, suspend } from "./review.ts";
import { api } from "./rpc.ts";
import { saves } from "./saved.ts";

export { awaiting } from "./history.ts";

type Forms = SessionApi<unknown>["form"];

const description = [
  "Ask the user to approve a push, deploy or post that needs their yes, such as a sensitive-repo push, a preview or production deploy, or an issue or PR comment.",
  "Give each effect's exact target and content; the user approves, holds or asks for changes to each one separately.",
  "Call it alone and end the turn. Approval covers that exact effect once; any change needs a new call.",
  "It runs nothing itself; an approved push comes back as one exact command for you to run.",
  instructions,
  guidance,
].join(" ");

const QUEUED =
  "Queued Publish review. End the turn now. Nothing is approved until the user answers each effect. Do not ask a separate question or repeat the effects.";

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const watch = (run: Run) =>
  run.ctx.event
    .subscribe({
      types: [
        "form.replied",
        "form.cancelled",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.inbox.enqueued",
        "session.moved",
        "session.archived",
        "session.deleted",
        "location.shutdown",
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "location.shutdown") {
            if (event.location && here(run, event.location)) yield* suspend(run);
            return;
          }
          const { sessionID } = event.data;
          const entry = offers.get(sessionID);
          if (!entry || !run.owned.has(entry)) return;
          if (event.type === "form.replied") return reply(entry, event.data.id, event.data.answer);
          if (event.type === "form.cancelled") return event.location && reply(entry, event.data.id);
          if (!follows(event, entry.sequence)) return;
          if (event.type === "session.execution.succeeded") return yield* idle(run, sessionID);
          if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
          if (event.type === "session.execution.started" && entry.restored && !entry.worker) return;
          if (event.type === "session.inbox.enqueued" && entry.restored && lostJob(run.file, event.data.item)) return;
          if (
            entry.sending &&
            (event.type === "session.execution.started" ||
              (event.type === "session.inbox.enqueued" && event.data.item?.type !== "user"))
          )
            return;
          invalidate(entry, "session");
          if (!entry.worker) yield* finish(run, entry);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

const register = Effect.fn("publish.register")(function* (run: Run, offer: Omit<Entry, "sequence">) {
  const prior = offers.get(offer.context.sessionID);
  if (prior?.restored && !prior.worker && run.owned.has(prior)) {
    prior.restored = undefined;
    invalidate(prior, "session");
    yield* finish(run, prior);
  }
  const entry = { ...offer, sequence: atCall(run.file, offer.context).sequence };
  const {
    context: { sessionID },
    local,
  } = entry;
  if (run.closed || !registerOffer(entry))
    return yield* new Tool.Error({ message: "Publish review or session input is already pending." });
  if (local) candidates.set(sessionID, local);
  const saved = yield* Effect.exit(run.saves.write(entry).pipe(Effect.andThen(run.records.register(entry))));
  if (Exit.isFailure(saved) || !current(entry) || run.closed) {
    invalidate(entry, "unknown");
    yield* finish(run, entry);
    return yield* new Tool.Error({ message: "Could not register the Publish review." });
  }
  end(sessionID, entry.pushes);
  const message = local
    ? `${QUEUED} Local plugin reviews take turns. If approved, use only the supplied landing command in the execution following approval.`
    : QUEUED;
  return { content: message, metadata: { handoff: "publish" } };
}, Effect.uninterruptible);

const queue = (run: Run) =>
  Effect.fn("publish.queue")(function* (input: Input, context: Tool.Context) {
    const { sessionID } = context;
    const session = yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie);
    const { busy, idle: ended } = session.time;
    if (
      context.agent !== "collab" ||
      ineligible(session) ||
      session.location.directory !== run.ctx.location.directory ||
      session.location.workspaceID !== run.ctx.location.workspaceID ||
      !busy ||
      (ended && DateTime.toEpochMillis(ended) >= DateTime.toEpochMillis(busy))
    )
      return yield* new Tool.Error({ message: "Only a running top-level Collab can offer Publish." });
    const { local, pushes } = yield* check(input, session.location.workspaceID);
    return yield* register(run, {
      context,
      input,
      local,
      pushes,
      busy: DateTime.toEpochMillis(busy),
      startedAt: Date.now(),
      file: run.file,
      directory: session.location.directory,
      workspaceID: session.location.workspaceID,
      owner: run.owned,
      ready: Deferred.makeUnsafe(),
      signal: Deferred.makeUnsafe(),
      stop: Deferred.makeUnsafe(),
    });
  });

export default Plugin.define({
  id: "publish",
  effect: (ctx) =>
    Effect.gen(function* () {
      if (!forms(ctx.session)) return yield* Effect.die(new Error("Publish requires session forms."));
      const file = located(ctx.app.channel);
      let emit = Effect.void;
      const records = ledger(
        file,
        ctx,
        Effect.suspend(() => emit),
      );
      yield* records
        .load()
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("publish: releases unavailable", cause),
          ),
        );
      const rpc = yield* ctx.rpc.register(api, { list: records.list }).pipe(Effect.orDie);
      emit = rpc.events.emit("changed", {}).pipe(Effect.ignoreCause);
      const run: Run = {
        ctx,
        api: ctx.session.form,
        file,
        owned: new Set(),
        scope: yield* Scope.Scope,
        records,
        saves: saves(ctx),
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          run.closed = true;
          for (const entry of run.owned) if (!entry.detached) detach(run, entry);
        }),
      );
      yield* watch(run);
      for (const entry of offers.values()) {
        if (
          !entry.detached ||
          entry.file !== file ||
          entry.directory !== ctx.location.directory ||
          entry.workspaceID !== ctx.location.workspaceID
        )
          continue;
        clearTimeout(entry.detached);
        entry.detached = undefined;
        entry.owner.delete(entry);
        entry.owner = run.owned;
        run.owned.add(entry);
        yield* adopt(run, entry);
      }
      yield* recover(run).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("publish: saved offers unavailable", cause),
        ),
      );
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
          input: Offer,
          options: { codemode: false, permission: "question" },
          execute: queue(run),
        }),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID }) => idle(run, sessionID));
    }),
});
