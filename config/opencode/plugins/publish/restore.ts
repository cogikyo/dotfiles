import { Agent } from "@opencode/schema/agent";
import type { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, Deferred, Effect, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { candidates } from "../guard/release.ts";
import { sequence } from "../mail/admission.ts";
import { latest, mourned, registration, replaced } from "./history.ts";
import { candidate } from "./offer.ts";
import { current, type Entry, invalidate, offers, registerOffer, type Run, tryReserveAdmission } from "./pending.ts";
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
    owner: run.owned,
    ready: Deferred.makeUnsafe(),
    signal: Deferred.makeUnsafe(),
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
  const { sessionID, messageID, id: callID } = entry.context;
  if (!isDeepStrictEqual(yield* run.saves.read(sessionID), entry.restored)) {
    entry.restored = undefined;
    entry.kept = true;
    invalidate(entry, "session");
    return yield* finish(run, entry);
  }
  yield* run.saves.write(entry);
  if (entry.local) candidates.set(sessionID, entry.local);
  const { file } = run;
  if (registration(entry) === "gone" || replaced(file, sessionID, messageID) || mourned(file, sessionID, callID))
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
  if (!here(run, session.location))
    return yield* run.api.list({ sessionID }).pipe(Effect.ignore, Effect.forkIn(run.scope), Effect.asVoid);
  if (run.closed) return;
  const live = offers.get(sessionID);
  if (live) return live.owner === run.owned ? undefined : yield* later(run, sessionID, tries);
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

export const recover = Effect.fn("publish.recover")(function* (run: Run) {
  const found = yield* run.saves.list();
  for (const sessionID of found) yield* restore(run, sessionID);
  if (found.some((sessionID) => !offers.has(sessionID)))
    yield* run.records.load().pipe(Effect.delay(grace), Effect.ignoreCause, Effect.forkIn(run.scope));
});

export const adopt = Effect.fn("publish.adopt")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (!entry.delivered && !entry.sending)
    yield* run.saves
      .write(entry)
      .pipe(Effect.catchCause((cause) => Effect.logError("publish: offer not saved", { sessionID, cause })));
  const status =
    entry.form && !entry.sending
      ? yield* run.api.get({ sessionID, formID: entry.form.id }).pipe(
          Effect.map(({ state }) => state.status),
          Effect.orElseSucceed(() => "closed" as const),
        )
      : "pending";
  const state = registration(entry);
  if (state === "gone") invalidate(entry, "session");
  else if (status !== "pending") {
    entry.kept = true;
    invalidate(entry, "reload");
  }
  if (!current(entry)) return yield* finish(run, entry);
  entry.sequence ??= sequence(run.file, sessionID);
  if (entry.worker || state === "idle") yield* start(run, entry);
});
