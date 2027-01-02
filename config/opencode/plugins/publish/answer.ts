import type { Form } from "@opencode/schema/form";
import { Deferred, Effect, Option, Predicate, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { here, standing } from "./history.ts";
import { drift } from "./landing.ts";
import { decide } from "./offer.ts";
import { type Entry, invalidate, type Run, withdrawn } from "./pending.ts";

export const bound = (entry: Entry, form: string) => ({
  form,
  root: entry.context.sessionID,
  items: entry.rows.map(({ item }) => item),
});

export function detail(run: Run, entry: Entry, info: Form.Info) {
  const ref = { sessionID: entry.context.sessionID, formID: info.id };
  return Effect.suspend(() => (here(entry) ? run.api.get(ref) : Effect.fail(new Error("Publish session moved.")))).pipe(
    Effect.repeat({
      while: ({ state }) => state.status === "pending" && Deferred.isDoneUnsafe(entry.signal),
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
    Effect.map(({ state, ...stored }) => (isDeepStrictEqual(info, stored) ? state : undefined)),
  );
}

const dismiss = Effect.fn("publish.dismiss")(function* (run: Run, entry: Entry, info: Form.Info) {
  const state = yield* detail(run, entry, info);
  if (state?.status !== "pending") return state;
  const { sessionID } = entry.context;
  yield* run.api
    .cancel({ sessionID, formID: info.id, message: "The session withdrew this Publish card." })
    .pipe(Effect.catchIf(Predicate.isTagged("Form.AlreadySettledError"), () => Effect.void));
  return yield* detail(run, entry, info);
});

const interruptedWithdrawal = Effect.fn("publish.interruptedWithdrawal")(function* (run: Run, entry: Entry) {
  const state = entry.form && (yield* dismiss(run, entry, entry.form).pipe(Effect.orElseSucceed(() => undefined)));
  entry.kept = !!entry.form && state?.status !== "cancelled";
  if (!entry.kept) entry.reason = "cancelled";
  return false;
});

export const close = Effect.fn("publish.close")(function* (run: Run, entry: Entry) {
  if (entry.reason === "reload" && withdrawn(entry)) return yield* interruptedWithdrawal(run, entry);
  if (!entry.form) return true;
  if (entry.sending) return false;
  const state = yield* detail(run, entry, entry.form);
  if (state?.status === "pending" && here(entry)) {
    yield* run.api.cancel({ sessionID: entry.context.sessionID, formID: entry.form.id });
    const proof = run.proofs.get(entry.context.sessionID);
    if (entry.reason === "session" && proof?.form === entry.form.id) proof.closed = true;
    return true;
  }
  if (state?.status === "answered") {
    const decisions = decide(bound(entry, entry.form.id), state.answer);
    if (decisions) yield* run.records.observed(entry, decisions);
  }
  return false;
});

const closed = (entry: Entry) =>
  Effect.sleep("5 seconds").pipe(Effect.andThen(Effect.sync(() => invalidate(entry, "cancelled"))));

const cancel = Effect.fn("publish.cancel")(function* (run: Run, entry: Entry, info: Form.Info) {
  yield* Deferred.await(entry.withdrawal);
  const state = yield* dismiss(run, entry, info);
  if (state?.status === "answered") return yield* Deferred.await(entry.signal);
  invalidate(entry, state?.status === "cancelled" ? "cancelled" : "unknown");
});

const monitor = Effect.fn("publish.monitor")(function* (run: Run, entry: Entry, info: Form.Info) {
  const { sessionID } = entry.context;
  while (true) {
    yield* Effect.sleep("15 seconds");
    if (!standing(entry) || ineligible(yield* run.ctx.session.get({ sessionID }))) return invalidate(entry, "session");
    const state = yield* detail(run, entry, info);
    if (!state) return invalidate(entry, "unknown");
    if (state.status === "cancelled") return yield* closed(entry);
    if (state.status === "answered") return;
    const reason = yield* drift(entry);
    if (reason) return invalidate(entry, reason);
  }
});

export const answer = Effect.fn("publish.answer")(function* (
  run: Run,
  entry: Entry,
  info: Form.Info,
  adopted: boolean,
) {
  const initial = yield* detail(run, entry, info).pipe(Effect.option);
  const stored = Option.getOrUndefined(initial);
  if (!stored) return invalidate(entry, adopted ? "reload" : "unknown");
  if (stored.status === "cancelled") return yield* closed(entry);
  if (!standing(entry)) return invalidate(entry, "session");
  if (stored.status === "pending" && !Deferred.isDoneUnsafe(entry.signal)) {
    entry.openedAt ??= Date.now();
    entry.confirmed = true;
    const { sessionID } = entry.context;
    yield* run.saves
      .clearWithdrawal(sessionID)
      .pipe(Effect.catchCause((cause) => Effect.logWarning("publish: withdrawal not cleared", { sessionID, cause })));
    yield* run.records.update(entry, { state: "review", formID: info.id });
    yield* Effect.raceAllFirst([Deferred.await(entry.signal), cancel(run, entry, info), monitor(run, entry, info)]);
  }
  entry.confirmed = false;
  if (!standing(entry)) return invalidate(entry, "session");
  const event = yield* Deferred.await(entry.signal).pipe(Effect.timeoutOption("1 second"));
  if (Option.isNone(event)) return invalidate(entry, adopted ? "reload" : "unknown");
  const state = yield* detail(run, entry, info);
  if (!state) return;
  if (state.status === "cancelled") return invalidate(entry, "cancelled");
  if (state.status !== "answered" || !isDeepStrictEqual(event.value, state.answer)) return;
  return event.value;
});
