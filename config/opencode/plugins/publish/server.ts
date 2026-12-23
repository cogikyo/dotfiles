import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Exit, Option, Schema, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { approve, end, prepare } from "../guard/push.ts";
import { candidates, preflight, stale, turn } from "../guard/release.ts";
import { atCall, follows, sequence } from "../mail/admission.ts";
import { located } from "../mail/store.ts";
import { answer, close } from "./answer.ts";
import { registration, strict, valid } from "./history.ts";
import { approved, conclude, drift, grantFor, revoke, untilSpent } from "./landing.ts";
import { interrupted, ledger } from "./ledger.ts";
import {
  candidate,
  decide,
  type Decision,
  form,
  guidance,
  Input,
  instructions,
  note,
  Offer,
  pushBrief,
} from "./offer.ts";
import { current, type Entry, invalidate, offers, registerOffer, release, reply, type Run } from "./pending.ts";
import { api } from "./rpc.ts";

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

const finish = Effect.fn("publish.finish")(function* (run: Run, entry: Entry) {
  if (offers.get(entry.context.sessionID) !== entry || !run.owned.delete(entry)) return;
  entry.confirmed = false;
  const { sessionID } = entry.context;
  const cleanup = Effect.gen(function* () {
    if (entry.grant) return yield* conclude(run.ctx, run.records, entry, entry.grant);
    if (entry.delivered) return;
    yield* close(run, entry).pipe(Effect.ignore);
    yield* run.records.update(entry, interrupted(entry.reason ?? "unknown"));
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        entry.grant?.close();
        if (entry.local && candidates.get(sessionID) === entry.local) candidates.delete(sessionID);
        release(entry);
        if (entry.permit) yield* turn.release(1);
      }),
    ),
    Effect.catchCause((cause) => Effect.logError("publish: cleanup failed", { sessionID, cause })),
  );
  if (entry.grant?.approval.attempt && !entry.grant.approval.result)
    return yield* cleanup.pipe(Effect.forkDetach({ startImmediately: true }), Effect.asVoid);
  yield* cleanup;
}, Effect.uninterruptible);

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
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const { sessionID } = event.data;
          const entry = offers.get(sessionID);
          if (!entry || !run.owned.has(entry)) return;
          if (event.type === "form.replied") return reply(entry, event.data.id, event.data.answer);
          if (event.type === "form.cancelled") return reply(entry, event.data.id);
          if (!follows(event, entry.sequence)) return;
          if (event.type === "session.execution.succeeded") return yield* idle(run, sessionID);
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

function grantPushes({ pushes, context }: Entry, decisions: Decision[]) {
  const given = new Map<number, string>();
  for (const [index, { kind }] of decisions.entries()) {
    const push = pushes?.[index];
    if (push && kind === "approved") given.set(index, approve(context.sessionID, push));
  }
  return given;
}

const settle = Effect.fn("publish.settle")(function* (run: Run, entry: Entry, info: Form.Info, adopted: boolean) {
  const { ctx, records } = run;
  const { sessionID, id: callID } = entry.context;
  const response = yield* answer(run, entry, info, adopted);
  if (!response) return;
  const decisions = decide(entry.input, info.id, response);
  if (decisions) {
    const observed = records.observed(entry, decisions);
    yield* decisions.every(({ kind }) => kind === "hold") ? observed.pipe(Effect.ignoreCause) : observed;
  }
  const local = approved(entry, decisions);
  const reason = local && (yield* drift(entry));
  if (ineligible(yield* ctx.session.get({ sessionID })) || !valid(entry)) return;
  const metadata = { source: "publish", formID: info.id, callID };
  entry.sending = true;
  if (!decisions)
    return yield* ctx.session.synthetic({
      sessionID,
      description: "Publish not approved: incomplete answer",
      text: "Publish not approved: the answer did not decide every effect. Nothing ran. Offer again only if the user still wants it.",
      resume: false,
      metadata: { ...metadata, state: "rejected" },
    });
  const grant = local && !reason ? grantFor(records, entry, info.id, local) : undefined;
  entry.grant = grant;
  const landing =
    grant ??
    (local && {
      index: local.index,
      step: "The refs could not be confirmed. Do not land or repeat the command. This approval is spent.",
    });
  const given = grantPushes(entry, decisions);
  if (landing) given.set(landing.index, landing.step);
  const { decisions: kinds, ...result } = note(entry.input, decisions, info.id, given);
  yield* ctx.session
    .synthetic({
      sessionID,
      ...result,
      resume: reason ? decisions.some(({ kind }, index) => index !== landing?.index && kind !== "hold") : result.resume,
      metadata: { ...metadata, state: "answered", decisions: kinds },
    })
    .pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          end(sessionID, entry.pushes);
          revoke(entry);
        }),
      ),
      Effect.andThen(() => {
        entry.delivered = true;
        return records.delivered(entry, decisions, reason);
      }),
      Effect.uninterruptible,
    );
  if (grant) yield* untilSpent(ctx, entry, grant);
});

const ask = Effect.fn("publish.ask")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  const reason = yield* drift(entry);
  if (reason) return invalidate(entry, reason);
  if (ineligible(yield* run.ctx.session.get({ sessionID })) || !valid(entry)) return invalidate(entry, "session");
  const adopted = !!entry.form;
  if (!entry.form) {
    yield* run.records.update(entry, { state: "opening" });
    if (!valid(entry)) return invalidate(entry, "session");
    entry.form = form(entry.context, entry.input);
    const created = yield* run.api.create(structuredClone(entry.form));
    if (!isDeepStrictEqual(entry.form, created)) return;
  }
  if (!valid(entry)) return invalidate(entry, "session");
  yield* settle(run, entry, entry.form, adopted);
});

const review = Effect.fn("publish.review")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (!entry.queued && !entry.form) {
    yield* run.ctx.session.wait({ sessionID });
    if (!valid(entry) || ineligible(yield* run.ctx.session.get({ sessionID }))) return invalidate(entry, "session");
    if (entry.local) {
      yield* run.records.update(entry, { state: "queued" });
      entry.queued = true;
    }
  }
  if (entry.local && !entry.permit) {
    if (!valid(entry)) return invalidate(entry, "session");
    const reason = yield* drift(entry);
    if (reason) return invalidate(entry, reason);
    yield* Deferred.await(entry.ready);
    if (!current(entry)) return;
    yield* Effect.uninterruptibleMask((restore) =>
      restore(turn.take(1)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            entry.permit = true;
          }),
        ),
      ),
    );
  }
  yield* ask(run, entry);
});

function detach(run: Run, entry: Entry) {
  entry.confirmed = false;
  entry.detached = setTimeout(() => {
    if (entry.owner !== run.owned) return;
    entry.detached = undefined;
    invalidate(entry, "reload");
    Effect.runFork(finish(run, entry));
  }, 5000);
  entry.detached.unref();
}

const start = (run: Run, entry: Entry) => {
  entry.worker = true;
  return Effect.raceFirst(review(run, entry), Deferred.await(entry.stop)).pipe(
    Effect.onExit((exit) =>
      Effect.suspend(() => {
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) && current(entry)) {
          if (!entry.sending && !Deferred.isDoneUnsafe(entry.signal)) {
            detach(run, entry);
            return Effect.void;
          }
          entry.reason = "reload";
        }
        return finish(run, entry);
      }),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("publish: review failed", { sessionID: entry.context.sessionID, cause }),
    ),
    Effect.forkIn(run.scope, { startImmediately: true }),
    Effect.asVoid,
  );
};

const register = Effect.fn("publish.register")(function* (run: Run, offer: Omit<Entry, "sequence">) {
  const entry = { ...offer, sequence: atCall(run.file, offer.context).sequence };
  const {
    context: { sessionID },
    local,
  } = entry;
  if (run.closed || !registerOffer(entry))
    return yield* new Tool.Error({ message: "Publish review or session input is already pending." });
  if (local) candidates.set(sessionID, local);
  const saved = yield* Effect.exit(run.records.register(entry));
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

const check = Effect.fn("publish.check")(function* (input: Input, workspaceID?: string) {
  const local = candidate(input);
  if (workspaceID && (local || input.effects.some(({ type }) => type === "push")))
    return yield* new Tool.Error({ message: "Only a local session can offer a push or a local landing." });
  const pushes = yield* Effect.tryPromise({
    try: (signal) =>
      Promise.all(
        input.effects.map(({ type, target, body }) =>
          type === "push" ? prepare(pushBrief(target, body)!.push, signal) : Promise.resolve(undefined),
        ),
      ),
    catch: (error) => new Tool.Error({ message: `Push not offered: ${(error as Error).message}` }),
  });
  const targets = pushes.flatMap((push) => push?.target ?? []);
  if (new Set(targets).size < targets.length)
    return yield* new Tool.Error({ message: "Push not offered: two effects push to the same branch of one remote." });
  const reason = local && ((yield* stale(local)) ?? (yield* preflight(local)));
  if (reason) return yield* new Tool.Error({ message: reason });
  return { local, pushes };
});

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

const idle = (run: Run, sessionID: string) =>
  Effect.suspend(() => {
    const entry = offers.get(sessionID);
    return entry && run.owned.has(entry) && !entry.worker ? start(run, entry) : Effect.void;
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
      const run: Run = { ctx, api: ctx.session.form, file, owned: new Set(), scope: yield* Scope.Scope, records };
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
        const state = registration(entry);
        if (state === "gone") {
          invalidate(entry, "session");
          yield* finish(run, entry);
        } else {
          entry.sequence ??= sequence(file, entry.context.sessionID);
          if (entry.worker || state === "idle") yield* start(run, entry);
        }
      }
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
