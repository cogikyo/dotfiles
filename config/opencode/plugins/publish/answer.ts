import type { Form } from "@opencode/schema/form";
import { Deferred, Effect, Option, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { here, standing } from "./history.ts";
import { drift } from "./landing.ts";
import { decide } from "./offer.ts";
import { type Entry, invalidate, type Run } from "./pending.ts";

export const bound = (entry: Entry, form: string) => ({
  form,
  root: entry.context.sessionID,
  items: entry.rows.map(({ item }) => item),
});

function detail(run: Run, entry: Entry, info: Form.Info) {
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

export const close = Effect.fn("publish.close")(function* (run: Run, entry: Entry) {
  if (!entry.form) return true;
  if (entry.sending) return false;
  const state = yield* detail(run, entry, entry.form);
  if (state?.status === "pending" && here(entry)) {
    yield* run.api.cancel({ sessionID: entry.context.sessionID, formID: entry.form.id });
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
    entry.confirmed = true;
    yield* run.records.update(entry, { state: "review", formID: info.id });
    yield* Effect.raceFirst(Deferred.await(entry.signal), monitor(run, entry, info));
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
