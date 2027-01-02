import { Agent } from "@opencode/schema/agent";
import type { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, Deferred, Effect, Exit, Option, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { candidates } from "../guard/release.ts";
import { status } from "../sessions/snooze/ledger.ts";
import { sequence } from "../mail/admission.ts";
import { stopped } from "../sessions/hold.ts";
import { detail } from "./answer.ts";
import { unchanged } from "./check.ts";
import { dropped, here as atHome, lasting, latest, mourned, registration, strayed } from "./history.ts";
import { drift } from "./landing.ts";
import { candidate, cardOnly } from "./offer.ts";
import {
  admission,
  answering,
  current,
  type Entry,
  invalidate,
  offers,
  onPublishReleased,
  registerOffer,
  reply,
  type Run,
  tryReserveAdmission,
  withdrawn,
} from "./pending.ts";
import { finish, start } from "./review.ts";
import { foreign } from "./owner.ts";
import { grace, type Saved } from "./saved.ts";
import { kinds } from "./set.ts";
import { find, tell } from "./tell.ts";

export const here = (run: Run, { directory, workspaceID }: { directory: string; workspaceID?: string }) =>
  directory === run.ctx.location.directory && workspaceID === run.ctx.location.workspaceID;

const discard = Effect.fn("publish.discard")(function* (run: Run, sessionID: Session.ID) {
  const release = tryReserveAdmission(sessionID);
  if (!release) return;
  yield* Effect.gen(function* () {
    if ((yield* run.saves.read(sessionID)) !== "unreadable") return;
    const call = latest(run.file, sessionID);
    if (call) yield* tell(run, { sessionID, ...call, why: "its saved copy could not be read after a restart" });
    yield* run.saves.remove(sessionID);
    yield* run.records.load();
  }).pipe(Effect.ensuring(Effect.sync(release)));
});

function revive(run: Run, session: Session.Info, saved: Saved): Entry {
  const { id: sessionID, location } = session;
  return {
    context: {
      sessionID,
      messageID: SessionMessage.ID.make(saved.messageID),
      id: Tool.CallID.make(saved.callID),
      agent: Agent.ID.make("collab"),
    },
    input: saved.input,
    rows: saved.rows,
    local: candidate(saved.input),
    busy: saved.busy,
    startedAt: saved.startedAt,
    sequence: sequence(run.file, sessionID),
    file: run.file,
    directory: location.directory,
    workspaceID: location.workspaceID,
    owner: run,
    signal: Deferred.makeUnsafe(),
    withdrawal: Deferred.makeUnsafe(),
    stop: Deferred.makeUnsafe(),
    restored: saved,
    offered: true,
  };
}

const settled = (run: Run, sessionID: string) =>
  Effect.suspend(() => (offers.has(sessionID) ? Effect.void : run.saves.remove(sessionID))).pipe(
    Effect.andThen(run.records.load()),
  );

const recorded = Effect.fn("publish.recorded")(function* (run: Run, sessionID: string, callID: string) {
  const ship = yield* run.ships.read(sessionID);
  if (ship?.callID !== callID) return false;
  yield* run.records.decided(sessionID, callID, kinds(ship));
  return true;
});

const later = (run: Run, sessionID: string, tries: number) =>
  tries
    ? restore(run, sessionID, tries - 1).pipe(Effect.delay("1 second"), Effect.forkIn(run.scope), Effect.asVoid)
    : Effect.logError("publish: saved offer still in use", { sessionID });

const resume = Effect.fn("publish.resume")(function* (run: Run, entry: Entry) {
  const { sessionID, id: callID } = entry.context;
  const saved = yield* run.saves.read(sessionID);
  if (!current(entry)) return;
  if (!isDeepStrictEqual(saved, entry.restored)) {
    entry.restored = undefined;
    entry.kept = true;
    invalidate(entry, "session");
    return yield* finish(run, entry);
  }
  yield* run.saves.write(entry);
  if (entry.local) candidates.set(sessionID, entry.local);
  if (registration(entry) === "gone" || dropped(entry) || mourned(run.file, sessionID, callID))
    invalidate(entry, "session");
  if (!current(entry)) return yield* finish(run, entry);
  yield* run.records.restore(entry, registration(entry) === "busy");
  if (current(entry) && !entry.worker && registration(entry) !== "busy") yield* start(run, entry);
});

const revisit = Effect.fn("publish.revisit")(function* (run: Run, sessionID: string, tries: number) {
  const saved = yield* run.saves.read(sessionID);
  if (!saved || (saved !== "unreadable" && foreign(saved.owner))) return;
  const session = yield* find(run, sessionID);
  if (!session) return yield* settled(run, sessionID);
  if (saved !== "unreadable" && saved.until)
    return saved.until > Date.now() ? undefined : yield* run.saves.remove(sessionID);
  if (!here(run, session.location))
    return yield* run.api.list({ sessionID }).pipe(Effect.ignore, Effect.forkIn(run.scope), Effect.asVoid);
  if (run.closed) return;
  const live = offers.get(sessionID);
  if (live) return live.owner === run ? undefined : yield* later(run, sessionID, tries);
  if (saved === "unreadable") return yield* discard(run, session.id);
  if (yield* recorded(run, sessionID, saved.callID)) return yield* settled(run, sessionID);
  const entry = revive(run, session, saved);
  if (!registerOffer(entry)) return yield* later(run, sessionID, tries);
  yield* resume(run, entry).pipe(
    Effect.onError(() => {
      entry.kept = true;
      invalidate(entry, "reload");
      return finish(run, entry);
    }),
  );
});

const restore = (run: Run, sessionID: string, tries = 60): Effect.Effect<void> =>
  revisit(run, sessionID, tries).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("publish: could not reopen offer", { sessionID, cause }),
    ),
  );

type Typed = { sessionID: Session.ID; callID: string; messageID: string; at: number };
type Check = (entry: Entry, form: string | undefined) => boolean;

const released = (sessionID: Session.ID, pending: (entry: Entry | undefined) => boolean) =>
  Effect.callback<void>((resume) => {
    const done = () => {
      if (pending(offers.get(sessionID))) return;
      stop();
      resume(Effect.void);
    };
    const stop = onPublishReleased((id) => id === sessionID && done());
    done();
    return Effect.sync(stop);
  });

const wait = Effect.timeoutOrElse({
  duration: "30 seconds",
  orElse: () =>
    new Tool.Error({
      message:
        "The Publish card may still be open, or Cullyn may have just answered. Check before offering anything else.",
    }),
});

const accepted = (run: Run, sessionID: string, callID: string) =>
  [...run.typed.values()].some((call) => call.sessionID === sessionID && call.callID === callID);
const answered = { content: "Cullyn already answered the Publish card. The result will follow." };
const gone = { content: "The Publish card is gone. Nothing ran and Cullyn can no longer approve it." };
const missing = () => new Tool.Error({ message: "There is no unanswered Publish card to take back." });
const unconfirmed = () =>
  new Tool.Error({
    message: "Could not confirm withdrawal of the Publish card. Check the card before offering anything else.",
  });

export const withdraw = Effect.fn("publish.withdraw")(function* (active: Run, { sessionID }: Tool.Context) {
  const entry = offers.get(sessionID);
  if (!entry) return yield* withdrawSaved(active, sessionID);
  if (!entry.offered || !current(entry)) return yield* missing();
  const run = entry.owner;
  const typed = accepted(run, sessionID, entry.context.id);
  if (!typed && !answering(entry)) {
    if (run.closed || !run.owned.has(entry))
      return yield* new Tool.Error({ message: "The Publish card is already closing." });
    Deferred.doneUnsafe(entry.withdrawal, Effect.void);
    if (!entry.worker) {
      invalidate(entry, "cancelled");
      yield* finish(run, entry);
    }
  }
  yield* released(sessionID, (live) => live === entry).pipe(wait);
  if (entry.delivered || typed) return answered;
  if (entry.kept || entry.reason !== "cancelled") return yield* unconfirmed();
  return gone;
});

const slot = Effect.fn("publish.slot")(function* (sessionID: string) {
  while (true) {
    const free = tryReserveAdmission(sessionID);
    const busy = admission(sessionID);
    if (free || !busy) return free;
    yield* Effect.promise(() => busy);
  }
});

const withdrawSaved = Effect.fn("publish.withdrawSaved")(function* (run: Run, sessionID: Session.ID) {
  const free = yield* Effect.acquireRelease(slot(sessionID).pipe(wait), (release) => Effect.sync(() => release?.()), {
    interruptible: true,
  });
  const saved = free && (yield* run.saves.lost(sessionID));
  if (!saved || (yield* run.ships.read(sessionID))?.callID === saved.callID) return yield* missing();
  if (accepted(run, sessionID, saved.callID)) return answered;
  yield* run.saves.withdraw(sessionID).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("publish: saved offer not removed", { sessionID, cause }).pipe(Effect.andThen(unconfirmed)),
    ),
    Effect.uninterruptible,
  );
  return gone;
}, Effect.scoped);

const direct = Effect.fn("publish.direct")(function* (
  run: Run,
  { sessionID, callID, messageID, at }: Typed,
  check?: Check,
) {
  const session = yield* find(run, sessionID);
  if (!session || (yield* recorded(run, sessionID, callID)))
    return check ? "the offer is gone or already answered" : undefined;
  const saved = yield* run.saves.lost(sessionID);
  if (saved?.callID !== callID) return "that card was already answered, replaced or reloading";
  if (saved.rows.some(({ item }) => cardOnly(item))) return "this offer needs its own card";
  if (yield* run.ships.busy(sessionID)) return "another approved set is still running";
  const entry = revive(run, session, saved);
  const form = check && (yield* run.saves.form(sessionID, saved));
  if (check && !check(entry, form)) return "the message no longer confirms this card";
  const end = (why: string) => run.saves.remove(sessionID).pipe(Effect.as(why));
  const stop = stopped(session);
  if (stop && stop.at > saved.startedAt) return yield* end("he hit Stop after it was offered");
  if (ineligible(session) || !lasting(entry))
    return yield* end(strayed(entry) ?? "another tool call followed it, or its session changed");
  const same = yield* drift(entry).pipe(
    Effect.flatMap((reason) => (reason ? Effect.succeed(reason === "refs" ? false : undefined) : unchanged(entry))),
    Effect.timeoutOption("15 seconds"),
    Effect.map(Option.getOrUndefined),
  );
  if (same === undefined) return "its commits couldn't be checked in time";
  if (!same) return yield* end("its commits or destinations changed");
  if (status(run.file, sessionID).held) return "this project is snoozing";
  if (check && !check(entry, form)) return "the message no longer confirms this card";
  if (entry.local) candidates.set(sessionID, entry.local);
  const ship = run.ships.create(
    { root: sessionID, callID, since: at, said: messageID },
    entry.rows,
    entry.rows.map(() => ({ kind: "approved" })),
  );
  yield* run.ships.save(ship).pipe(
    Effect.andThen(
      run.saves.remove(sessionID).pipe(
        Effect.andThen(run.records.restore(entry, false)),
        Effect.andThen(run.records.decided(sessionID, callID, kinds(ship))),
        Effect.catchCause((cause) => Effect.logError("publish: typed answer not listed", { sessionID, cause })),
      ),
    ),
    Effect.andThen(run.ships.drive(sessionID).pipe(Effect.forkIn(run.scope))),
    Effect.uninterruptible,
  );
});

export const submit = (run: Run, typed: Typed, check?: Check) =>
  Effect.gen(function* () {
    const closing = released(typed.sessionID, (live) => live?.context.id === typed.callID);
    yield* check ? closing.pipe(wait) : closing;
    const ready = slot(typed.sessionID);
    const free = yield* Effect.acquireRelease(
      check ? ready.pipe(wait) : ready,
      (release) => Effect.sync(() => release?.()),
      { interruptible: true },
    );
    return yield* (free ? direct(run, typed, check) : Effect.succeed("a newer offer replaced it")).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("publish: typed approval failed", { ...typed, cause }).pipe(
              Effect.as("Publish hit an error"),
            ),
      ),
    );
  }).pipe(Effect.scoped);

export const take = (run: Run, typed: Typed) =>
  submit(run, typed).pipe(
    Effect.flatMap((why) => (why ? tell(run, { ...typed, why, typed: true }) : Effect.void)),
    Effect.catchCause((cause) => Effect.logError("publish: typed approval not reported", { ...typed, cause })),
    Effect.uninterruptible,
  );

export const recover = Effect.fn("publish.recover")(function* (run: Run) {
  const found = yield* run.saves.list();
  for (const sessionID of found) yield* restore(run, sessionID);
  if (found.some((sessionID) => !offers.has(sessionID)))
    yield* run.records.load().pipe(Effect.delay(grace), Effect.ignoreCause, Effect.forkIn(run.scope));
});

const adoptForm = Effect.fn("publish.adoptForm")(function* (run: Run, entry: Entry) {
  const shown = entry.form;
  if (!shown || entry.sending) return;
  const found = yield* Effect.exit(detail(run, entry, shown));
  if (Exit.isFailure(found)) {
    if (atHome(entry)) {
      entry.kept = !entry.delivered;
      invalidate(entry, "reload");
    } else invalidate(entry, "session");
    return;
  }
  const formState = found.value;
  if (!formState) return invalidate(entry, "unknown");
  if (formState.status === "cancelled") {
    if (Deferred.isDoneUnsafe(entry.signal) && (yield* Deferred.await(entry.signal)) !== undefined)
      return invalidate(entry, "unknown");
    return invalidate(entry, "cancelled");
  }
  if (formState.status !== "answered") return;
  if (!Deferred.isDoneUnsafe(entry.signal)) return reply(entry, shown.id, entry.startedAt, formState.answer);
  if (!isDeepStrictEqual(yield* Deferred.await(entry.signal), formState.answer)) invalidate(entry, "unknown");
});

export const adopt = Effect.fn("publish.adopt")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (withdrawn(entry)) {
    invalidate(entry, "reload");
    return yield* finish(run, entry);
  }
  if (!entry.delivered && !entry.sending)
    yield* run.saves
      .write(entry)
      .pipe(Effect.catchCause((cause) => Effect.logError("publish: offer not saved", { sessionID, cause })));
  const state = registration(entry);
  if (state === "gone" || dropped(entry)) {
    invalidate(entry, "session");
    return yield* finish(run, entry);
  }
  yield* adoptForm(run, entry);
  if (!current(entry)) return yield* finish(run, entry);
  entry.sequence ??= sequence(run.file, sessionID);
  if (entry.worker || state === "idle") yield* start(run, entry);
});
