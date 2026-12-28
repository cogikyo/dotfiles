import type { Form } from "@opencode/schema/form";
import { Cause, Deferred, Effect, Exit, Predicate } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { candidates } from "../guard/release.ts";
import { answer, bound, close } from "./answer.ts";
import { unchanged } from "./check.ts";
import { standing, strayed, valid } from "./history.ts";
import { drift } from "./landing.ts";
import { interrupted } from "./ledger.ts";
import { cardOnly, decide, form } from "./offer.ts";
import { current, type Entry, invalidate, offers, release, type Run, withdrawn } from "./pending.ts";
import { lasts } from "./saved.ts";
import { approved, kinds } from "./set.ts";
import { status } from "../sessions/snooze/ledger.ts";
import { tell } from "./tell.ts";

const causes = {
  refs: "its commits or destinations changed",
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
  let lost = false;
  const cleanup = Effect.gen(function* () {
    if (entry.delivered) return;
    const open = yield* close(run, entry).pipe(
      Effect.catch((error) => Effect.succeed(Predicate.isTagged(error, "Form.NotFoundError"))),
    );
    if (entry.kept) return;
    lost =
      open &&
      !withdrawn(entry) &&
      !!entry.offered &&
      entry.answered === undefined &&
      entry.reason !== "cancelled" &&
      entry.reason !== "refs" &&
      !entry.rows.some(({ item }) => cardOnly(item));
    if (lost) yield* run.saves.write(entry, Date.now() + lasts);
    yield* run.records.update(entry, interrupted(entry.reason ?? "unknown"));
    yield* mourn(run, entry);
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        entry.kept = !entry.delivered;
      }),
    ),
    Effect.ensuring(
      Effect.suspend(() => {
        if (entry.kept || lost) return Effect.void;
        return !entry.delivered && withdrawn(entry) ? run.saves.withdraw(sessionID) : run.saves.remove(sessionID);
      }).pipe(
        Effect.catchCause((cause) => {
          entry.kept = true;
          return Effect.logError("publish: saved offer not removed", { sessionID, cause });
        }),
      ),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        if (!entry.delivered && entry.local && candidates.get(sessionID) === entry.local) candidates.delete(sessionID);
        release(entry);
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
    if (status(run.file, sessionID).held) return invalidate(entry, "session");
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

const prepare = Effect.fn("publish.prepare")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (!entry.form) yield* run.ctx.session.wait({ sessionID });
  if (!valid(entry) || ineligible(yield* run.ctx.session.get({ sessionID }))) return invalidate(entry, "session");
  const reason = yield* drift(entry);
  if (reason) return invalidate(entry, reason);
  if (entry.form) return;
  yield* run.records.update(entry, { state: "opening" });
  if (!(yield* unchanged(entry))) return invalidate(entry, "refs");
});

const ask = Effect.fn("publish.ask")(function* (run: Run, entry: Entry) {
  const adopted = !!entry.form;
  const ready = prepare(run, entry);
  yield* adopted ? ready : Effect.raceFirst(ready, Deferred.await(entry.withdrawal));
  if (!entry.form) {
    if (withdrawn(entry)) return invalidate(entry, "cancelled");
    if (!valid(entry)) return invalidate(entry, "session");
    entry.form = form(
      entry.context,
      entry.rows.map(({ item }) => item),
    );
    const created = yield* run.api.create(structuredClone(entry.form)).pipe(Effect.uninterruptible);
    if (!isDeepStrictEqual(entry.form, created)) return;
  }
  if (!valid(entry)) return invalidate(entry, "session");
  yield* settle(run, entry, entry.form, adopted);
});

export function detach(run: Run, entry: Entry) {
  entry.confirmed = false;
  entry.detached = setTimeout(() => {
    if (entry.owner !== run) return;
    entry.detached = undefined;
    entry.kept = !entry.delivered;
    invalidate(entry, "reload");
    Effect.runFork(finish(run, entry));
  }, 5000);
  entry.detached.unref();
}

export const start = (run: Run, entry: Entry) => {
  entry.worker = true;
  return Effect.raceFirst(ask(run, entry), Deferred.await(entry.stop)).pipe(
    Effect.onExit((exit) =>
      Effect.suspend(() => {
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) && current(entry)) {
          if (!withdrawn(entry) && !entry.sending && !Deferred.isDoneUnsafe(entry.signal)) {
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
