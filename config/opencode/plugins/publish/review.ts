import type { Form } from "@opencode/schema/form";
import { Cause, Deferred, Effect, Exit } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { candidates, turn } from "../guard/release.ts";
import { answer, bound, close } from "./answer.ts";
import { unchanged } from "./check.ts";
import { standing, strayed, valid } from "./history.ts";
import { drift } from "./landing.ts";
import { interrupted } from "./ledger.ts";
import { decide, form } from "./offer.ts";
import { current, type Entry, invalidate, offers, release, type Run } from "./pending.ts";
import { approved, kinds } from "./set.ts";
import { tell } from "./tell.ts";

const causes = {
  refs: "its commits or base moved",
  session: "another tool call followed it, or its session changed",
  unknown: "its commits or its answer could not be confirmed",
};

const mourn = (run: Run, entry: Entry) => {
  const { reason, cause, offered, context, rows, form: shown } = entry;
  if (reason === "cancelled" || !offered) return Effect.void;
  const { sessionID, messageID, id: callID } = context;
  return tell(run, {
    sessionID,
    messageID,
    callID,
    items: rows.map(({ item }) => item),
    formID: shown?.id,
    why: strayed(entry) ?? cause ?? causes[reason === "refs" || reason === "session" ? reason : "unknown"],
  });
};

export const finish = Effect.fn("publish.finish")(function* (run: Run, entry: Entry) {
  if (offers.get(entry.context.sessionID) !== entry || !run.owned.delete(entry)) return;
  entry.confirmed = false;
  entry.kept ||= run.closed && !entry.delivered;
  const { sessionID } = entry.context;
  const cleanup = Effect.gen(function* () {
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
        if (!entry.delivered && entry.local && candidates.get(sessionID) === entry.local) candidates.delete(sessionID);
        release(entry);
        if (entry.permit) yield* turn.release(1);
      }),
    ),
    Effect.catchCause((cause) => Effect.logError("publish: cleanup failed", { sessionID, cause })),
  );
  yield* cleanup;
}, Effect.uninterruptible);

const settle = Effect.fn("publish.settle")(function* (run: Run, entry: Entry, info: Form.Info, adopted: boolean) {
  const { ctx, records, ships } = run;
  const { sessionID, id: callID } = entry.context;
  const response = yield* answer(run, entry, info, adopted);
  if (!response) return;
  const offer = bound(entry, info.id);
  const decisions = decide(offer, response);
  if (decisions) yield* records.observed(entry, decisions);
  if (ineligible(yield* ctx.session.get({ sessionID })) || !standing(entry)) return invalidate(entry, "session");
  entry.sending = true;
  if (decisions) {
    const ship = ships.create(
      {
        root: sessionID,
        callID,
        form: info.id,
        ...(entry.answered !== undefined && { since: entry.answered }),
        ...(entry.chat?.settled && { said: entry.chat.messageID }),
      },
      entry.rows,
      decisions,
    );
    const drive = ships.drive(sessionID);
    yield* ships.save(ship).pipe(
      Effect.andThen(() => {
        entry.delivered = true;
        return records
          .decided(sessionID, callID, kinds(ship))
          .pipe(Effect.catchCause((cause) => Effect.logError("publish: answer not listed", { sessionID, cause })));
      }),
      Effect.andThen(approved(ship) ? drive.pipe(Effect.forkIn(run.scope)) : drive),
      Effect.uninterruptible,
    );
    return;
  }
  yield* ctx.session
    .synthetic({
      sessionID,
      description: "Publish not approved: unreadable answer",
      text: "Publish not approved: the answer didn't match this offer. Nothing ran. Offer again only if the user still wants it.",
      resume: false,
      metadata: { source: "publish", formID: info.id, callID, state: "rejected" },
    })
    .pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          entry.delivered = true;
        }),
      ),
      Effect.uninterruptible,
    );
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
    entry.form = form(
      entry.context,
      entry.rows.map(({ item }) => item),
    );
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
