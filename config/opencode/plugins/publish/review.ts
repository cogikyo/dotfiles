import type { Form } from "@opencode/schema/form";
import { Cause, Deferred, Effect, Exit } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { approve, end } from "../guard/push.ts";
import { candidates, turn } from "../guard/release.ts";
import { answer, close } from "./answer.ts";
import { unchanged } from "./check.ts";
import { valid } from "./history.ts";
import { approved, conclude, drift, grantFor, revoke, untilSpent } from "./landing.ts";
import { interrupted } from "./ledger.ts";
import { decide, type Decision, form, note } from "./offer.ts";
import { current, type Entry, invalidate, offers, release, type Run } from "./pending.ts";
import { tell } from "./tell.ts";

const causes = {
  refs: "its commits or base moved",
  session: "it no longer matched this session after a restart",
  unknown: "its commits or its answer could not be confirmed",
};

const mourn = (run: Run, { reason, worker, restored, context, input, form: shown }: Entry) => {
  if (reason === "cancelled") return Effect.void;
  const cause = reason === "refs" || reason === "session" ? reason : "unknown";
  if (cause === "session" ? !restored || shown : !restored && !worker) return Effect.void;
  const { sessionID, messageID, id: callID } = context;
  return tell(run, { sessionID, messageID, callID, input, formID: shown?.id, why: causes[cause] });
};

export const finish = Effect.fn("publish.finish")(function* (run: Run, entry: Entry) {
  if (offers.get(entry.context.sessionID) !== entry || !run.owned.delete(entry)) return;
  entry.confirmed = false;
  entry.kept ||= run.closed && !entry.delivered;
  const { sessionID } = entry.context;
  const cleanup = Effect.gen(function* () {
    if (entry.grant) return yield* conclude(run.ctx, run.records, entry, entry.grant);
    if (entry.delivered) return;
    yield* close(run, entry).pipe(Effect.ignore);
    if (entry.kept) return;
    yield* run.records.update(entry, interrupted(entry.reason ?? "unknown"));
    yield* mourn(run, entry);
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        entry.kept = !entry.delivered;
      }),
    ),
    Effect.ensuring(
      Effect.suspend(() => (entry.kept ? Effect.void : run.saves.remove(sessionID))).pipe(
        Effect.catchCause((cause) => Effect.logError("publish: saved offer not removed", { sessionID, cause })),
      ),
    ),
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

function grantPushes({ pushes, context }: Entry, decisions: Decision[]) {
  const given = new Map<number, string>();
  for (const [index, { kind }] of decisions.entries()) {
    const push = pushes?.[index];
    if (push && kind === "approved") given.set(index, approve(context.sessionID, push));
  }
  return given;
}

const spent = {
  refs: "Its commits or base moved before it could land, so nothing landed. This approval is spent. Check the current state and call publish again only if it is still wanted.",
  unknown:
    "Its refs could not be confirmed, so the landing did not run. This approval is spent. Check master before you call publish again.",
};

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
  if (ineligible(yield* ctx.session.get({ sessionID })) || !valid(entry)) return invalidate(entry, "session");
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
  const landing = grant ?? (local && reason && { index: local.index, step: spent[reason] });
  const given = grantPushes(entry, decisions);
  if (landing) given.set(landing.index, landing.step);
  const { decisions: kinds, ...result } = note(entry.input, decisions, info.id, given);
  yield* ctx.session
    .synthetic({
      sessionID,
      ...result,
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
    if (!(yield* unchanged(entry))) return invalidate(entry, "refs");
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
      if (!(yield* unchanged(entry))) return invalidate(entry, "refs");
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

export function detach(run: Run, entry: Entry) {
  entry.confirmed = false;
  entry.detached = setTimeout(() => {
    if (entry.owner !== run.owned) return;
    entry.detached = undefined;
    entry.kept = !entry.delivered;
    invalidate(entry, "reload");
    Effect.runFork(finish(run, entry));
  }, 5000);
  entry.detached.unref();
}

export const start = (run: Run, entry: Entry) => {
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
          entry.kept = !entry.delivered;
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

export const idle = (run: Run, sessionID: string) =>
  Effect.suspend(() => {
    const entry = offers.get(sessionID);
    return entry && run.owned.has(entry) && !entry.worker ? start(run, entry) : Effect.void;
  });

export const suspend = Effect.fn("publish.suspend")(function* (run: Run) {
  run.closed = true;
  for (const entry of run.owned) {
    if (entry.sending) continue;
    invalidate(entry, "reload");
    if (!entry.worker) yield* finish(run, entry);
  }
});
