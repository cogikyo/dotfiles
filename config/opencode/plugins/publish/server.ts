import type { OpenCodeEvent } from "@opencode/client/effect";
import { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Exit, Option, Schedule, Schema, Scope, Stream } from "effect";
import { cancelDetach, snapshot } from "../done/reload.ts";
import { ineligible } from "../done/state.ts";
import { candidates } from "../guard/release.ts";
import { atCall, follows } from "../mail/admission.ts";
import { beforeOffer } from "../mail/consumer.ts";
import { located } from "../mail/store.ts";
import { stopped } from "../sessions/hold.ts";
import { dispatch } from "../sessions/snooze/ledger.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { check } from "./check.ts";
import { dropped } from "./history.ts";
import { interrupted, ledger } from "./ledger.ts";
import { buying, Call, guidance, type Input, instructions, name } from "./offer.ts";
import {
  current,
  type Entry,
  invalidate,
  offers,
  registerOffer,
  reply,
  type Run,
  tryReserveAdmission,
} from "./pending.ts";
import { adopt, here, recover, take, withdraw } from "./restore.ts";
import { guest } from "./rebase.ts";
import { tidy } from "./replay.ts";
import { detach, finish, idle, suspend } from "./review.ts";
import { api } from "./rpc.ts";
import { approve } from "./said.ts";
import { saves } from "./saved.ts";
import { approved, progress, ships, shipping, type Ship } from "./set.ts";
import { find } from "./tell.ts";
import { prompt, yes } from "./yes.ts";

export { awaiting } from "./history.ts";

const exact = Schema.decodeUnknownOption(Call, { onExcessProperty: "error" });

const description = [
  "Ask the user to approve purchases, pushes that need their yes, deploys, and every issue, PR, comment, review or release posted in their name.",
  "Pass everything that ships together as one set of 1–8 effects in the order they run. The user approves the whole set at once, holds back any item, or asks for changes.",
  "Publish runs approved pushes, local landings and posts itself, one at a time, each only after the last is confirmed, and stops the set at the first failure or doubt.",
  "It hands you an approved deploy or buy to run once; report it with `report` before anything after it starts.",
  "Only when Publish pauses for a mechanical rebase, submit `rebase: { item, tip, summary }` after rerunning checks. Passing tests alone never prove equivalence. Use `withdraw: true` to abandon a pause or take back an unanswered card. Changes to behavior or risk need fresh approval.",
  "Call it alone and end the turn, unless the result says the running plan already approved the set. An approval covers exactly these effects once; any change needs a new call.",
  "If Cullyn clearly says to ship the whole open set now, use `yes` with his whole message verbatim, including unrelated discussion. Judge intent in context, not by keywords. Never infer approval from a question alone, quoted mention, condition, partial yes, reservation, hold or unclear target. Never use it for sensitive or force pushes, posts, buys, plans or the bare `just send it` shortcut.",
  "A post is the exact text the user will read before approving, so draft it in full. Never post any other way.",
  instructions,
  guidance,
  `\n${buying}`,
].join(" ");

const QUEUED =
  "Queued Publish review. End the turn now. Nothing is approved until the user answers. Do not ask a separate question or repeat the effects.";

const events = [
  "form.replied",
  "form.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.delivery.changed",
  "session.inbox.cancelled",
  "session.moved",
  "session.archived",
  "session.deleted",
  "location.shutdown",
] as const;

type Watched = Extract<OpenCodeEvent, { type: Exclude<(typeof events)[number], "location.shutdown"> }>;

function interrupt(run: Run, event: Watched) {
  const { sessionID } = event.data;
  if (!shipping(sessionID)) return;
  if (event.type === "session.deleted") return run.ships.abandon(sessionID);
  if (event.type === "session.archived" || event.type === "session.moved")
    return run.ships.clear(sessionID, "The session was archived or moved.");
  if (event.type === "session.execution.interrupted")
    return run.ctx.session.get({ sessionID: event.data.sessionID }).pipe(
      Effect.flatMap((session) =>
        stopped(session) && here(run, session.location) ? run.ships.clear(sessionID) : Effect.void,
      ),
      Effect.ignore,
    );
  if (
    event.type === "session.inbox.enqueued" &&
    event.data.item?.type === "user" &&
    guest(event.data.item.payload?.metadata)
  )
    return run.ships.clear(sessionID, "A guest message reached this session.");
}

export const watch = (run: Run) =>
  run.ctx.event.subscribe({ types: events }).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.type === "location.shutdown") {
          if (event.location && here(run, event.location)) yield* suspend(run);
          return;
        }
        const { sessionID } = event.data;
        const proof = run.proofs.get(sessionID);
        if (event.type === "session.inbox.delivery.changed" || event.type === "session.inbox.cancelled") {
          if (proof?.messageID === event.data.inboxID) run.proofs.delete(sessionID);
          return;
        }
        if (event.type === "session.inbox.enqueued" && proof?.messageID === event.data.inboxID)
          proof.admitted = event.data.item?.type === "user" && event.data.item.delivery === "steer";
        const clear = interrupt(run, event);
        if (clear) yield* clear.pipe(Effect.forkIn(run.scope));
        const entry = offers.get(sessionID);
        const messageID = event.type === "session.inbox.enqueued" ? event.data.inboxID : "";
        const typed = run.typed.get(messageID);
        if (typed) {
          yield* take(run, { ...typed, messageID, at: event.created }).pipe(Effect.forkIn(run.scope));
          run.typed.delete(messageID);
          if (entry?.context.id === typed.callID && Deferred.isDoneUnsafe(entry.signal)) {
            entry.chat = { messageID, admitted: true };
            return;
          }
        }
        if (!entry || !run.owned.has(entry)) return;
        if (event.type === "form.replied") return reply(entry, event.data.id, event.created, event.data.answer);
        if (event.type === "form.cancelled") return event.location && reply(entry, event.data.id, event.created);
        if (entry.chat && !entry.sending) {
          if (event.type === "session.inbox.enqueued" && event.data.inboxID === entry.chat.messageID) {
            yield* approve(run, entry, entry.chat);
            if (entry.chat.settled) entry.answered ??= event.created;
            return;
          }
          if (event.type === "session.execution.started" && entry.chat.admitted) return;
        }
        if (!follows(event, entry.sequence)) return;
        if (event.type === "session.execution.succeeded") return yield* idle(run, sessionID);
        if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
        if (
          !typed &&
          event.type !== "session.archived" &&
          event.type !== "session.deleted" &&
          event.type !== "session.moved"
        ) {
          const gone = yield* Effect.try(() => dropped(entry)).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("publish: kept a card unchecked", { sessionID, cause }).pipe(Effect.as(false)),
            ),
          );
          const ended = event.type === "session.execution.failed" || event.type === "session.execution.interrupted";
          if (!gone) return ended ? yield* idle(run, sessionID) : undefined;
        }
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

const pending = () => new Tool.Error({ message: "Publish review, approved work or session input is already pending." });

const generation = (file: string, id: string) =>
  Effect.try({
    try: () => dispatch(file, id),
    catch: (error) =>
      new Tool.Error({ message: error instanceof Error ? error.message : "Cannot check Project Snooze." }),
  });

const register = Effect.fn("publish.register")(function* (run: Run, offer: Omit<Entry, "sequence">) {
  const entry = { ...offer, sequence: atCall(run.file, offer.context).sequence };
  const {
    context: { sessionID },
    local,
  } = entry;
  if (run.closed || shipping(sessionID) || !registerOffer(entry)) return yield* pending();
  if (local) candidates.set(sessionID, local);
  const saved = yield* Effect.exit(run.saves.write(entry).pipe(Effect.andThen(run.records.register(entry))));
  if (Exit.isFailure(saved) || !current(entry) || run.closed) {
    invalidate(entry, "unknown");
    yield* finish(run, entry);
    return yield* new Tool.Error({ message: "Could not register the Publish review." });
  }
  entry.offered = true;
  const message = local
    ? `${QUEUED} If approved, Publish lands it itself, even if master has moved forward by then.`
    : QUEUED;
  return { content: message, metadata: { handoff: "publish" } };
}, Effect.uninterruptible);

const goes = Effect.fn("publish.goes")(function* (run: Run, sessionID: string, rows: Entry["rows"]) {
  if (rows.some(({ item, push }) => item.kind === "buy" || push?.old)) return;
  const { goes } = yield* run.ctx
    .rpc(workflow)
    .match({ sessionID, items: rows.map(({ item }) => item) })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logError("publish: plan approvals unavailable", { sessionID, cause }).pipe(Effect.as({ goes: [] })),
      ),
    );
  return goes.length === rows.length ? rows.map((row, index) => ({ ...row, go: goes[index] })) : undefined;
});

const queue = Effect.fn("publish.queue")(function* (run: Run, input: Input, context: Tool.Context) {
  const { sessionID, id: callID } = context;
  const session = yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie);
  const { busy, idle: ended } = session.time;
  if (
    context.agent !== "collab" ||
    ineligible(session) ||
    !here(run, session.location) ||
    !busy ||
    (ended && DateTime.toEpochMillis(ended) >= DateTime.toEpochMillis(busy))
  )
    return yield* new Tool.Error({ message: "Only a running top-level Collab can offer Publish." });
  if (offers.has(sessionID))
    return yield* new Tool.Error({
      message: "Cullyn still has a Publish card to answer. Call publish({ withdraw: true }) before offering another.",
    });
  const reviewed = yield* generation(run.file, sessionID);
  if (yield* run.ships.busy(sessionID))
    return yield* new Tool.Error({
      message: "The last approved set is still running. Report its deploy or buy, or wait for its result.",
    });
  const { local, rows } = yield* check(input, session.location.workspaceID);
  const allowed = yield* goes(run, sessionID, rows);
  if (allowed) {
    const release = yield* Effect.acquireRelease(
      Effect.sync(() => tryReserveAdmission(sessionID)),
      (free) => Effect.sync(() => free?.()),
    );
    if (!release || run.closed || (yield* run.ships.busy(sessionID))) return yield* pending();
    if ((yield* generation(run.file, sessionID)) !== reviewed)
      return yield* new Tool.Error({ message: "Project hold changed. Offer the set again for Cullyn to approve." });
    if (local) candidates.set(sessionID, local);
    yield* run.saves.remove(sessionID);
    yield* run.ships.save(run.ships.create({ root: sessionID, callID, since: Date.now() }, allowed));
    yield* run.ships.drive(sessionID).pipe(Effect.forkIn(run.scope));
    return { content: "The running plan already approved this set, so it has started. Its result will follow." };
  }
  yield* Effect.tryPromise({
    try: () => beforeOffer(run.file, context),
    catch: (error) =>
      new Tool.Error({ message: error instanceof Error ? error.message : "Cannot check waiting mail." }),
  });
  yield* generation(run.file, sessionID);
  return yield* register(run, {
    context,
    input,
    local,
    rows,
    busy: DateTime.toEpochMillis(busy),
    startedAt: Date.now(),
    file: run.file,
    directory: session.location.directory,
    workspaceID: session.location.workspaceID,
    owner: run,
    signal: Deferred.makeUnsafe(),
    withdrawal: Deferred.makeUnsafe(),
    stop: Deferred.makeUnsafe(),
  });
}, Effect.scoped);

const execute = (run: Run) =>
  Effect.fn("publish.execute")(function* (
    { effects, report, rebase, withdraw: back, yes: words }: Call,
    context: Tool.Context,
  ) {
    if (effects) return yield* queue(run, { effects }, context);
    if (words) return yield* yes(run, context, words);
    if (rebase) return yield* run.ships.rebase(context, rebase, run);
    if (back) return yield* withdraw(run, context);
    const { sessionID } = context;
    if (!(yield* run.ships.report(sessionID, report!)))
      return yield* new Tool.Error({ message: `No approved deploy or buy ${report!.item} is waiting for a report.` });
    yield* run.ships.drive(sessionID).pipe(Effect.forkIn(run.scope));
    return { content: "Reported. The rest of the set and its result will follow." };
  });

const resume = Effect.fn("publish.reopen")(function* (run: Run) {
  for (const { root } of yield* run.ships.adopt()) {
    const session = yield* find(run, root);
    if (!session) yield* run.ships.abandon(root).pipe(Effect.forkIn(run.scope));
    else if (here(run, session.location)) yield* run.ships.resume(root).pipe(Effect.forkIn(run.scope));
    else yield* run.api.list({ sessionID: session.id }).pipe(Effect.ignore, Effect.forkIn(run.scope));
  }
});

const shown = ({ root, callID, form, ended, rows }: Ship) => ({
  callID,
  ...(form && { form }),
  ...(ended && !shipping(root, callID) && { ended }),
  rows: rows.map(({ item, state, note, reported }) => ({
    id: item.id,
    kind: item.kind,
    name: name(item),
    target: item.target,
    state,
    ...(note && { note }),
    ...(reported && { reported }),
  })),
});

const setup = Effect.fn("publish.setup")(function* (ctx: Plugin.Context) {
  const file = located(ctx.app.channel);
  const before = yield* snapshot(ctx);
  let emit = Effect.void;
  const records = ledger(
    file,
    ctx,
    Effect.suspend(() => emit),
  );
  const sets = ships(ctx, {
    file,
    retire: (root, form, items) =>
      ctx
        .rpc(workflow)
        .retire({ sessionID: root, form, items })
        .pipe(Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") })),
    spend: (root, go, item, by) =>
      ctx
        .rpc(workflow)
        .spend({ sessionID: root, go, item, by })
        .pipe(
          Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
          Effect.map(({ refused }) => refused),
          Effect.catchCause((cause) =>
            Effect.logError("publish: could not spend a plan approval", { root, cause }).pipe(
              Effect.as("The plan's approval could not be checked."),
            ),
          ),
        ),
    landing: ({ root, callID }, index, state) =>
      records
        .mark(root, callID, index, state === "landing" || state === "landed" ? { state } : interrupted(state))
        .pipe(Effect.catchCause((cause) => Effect.logError("publish: landing not recorded", { root, cause }))),
    changed: Effect.suspend(() => emit),
  });
  yield* sets.adopt().pipe(
    Effect.andThen(records.load()),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("publish: releases unavailable", cause),
    ),
  );
  const rpc = yield* ctx.rpc
    .register(api, {
      list: records.list,
      set: ({ sessionID }) =>
        sets.read(sessionID).pipe(
          Effect.orDie,
          Effect.map((ship) => (ship ? { set: shown(ship) } : {})),
        ),
      taken: ({ sessionID, formID }) =>
        Effect.gen(function* () {
          const open = offers.get(sessionID)?.form?.id === formID;
          const ship = yield* sets.read(sessionID);
          return { state: ship?.form === formID ? "saved" : open ? "open" : "lost" } as const;
        }).pipe(Effect.orDie),
      live: () =>
        sets.list().pipe(
          Effect.orDie,
          Effect.map((all) => ({
            sets: all.filter(approved).map((ship) => ({ root: ship.root, at: ship.at, ...progress(ship) })),
          })),
        ),
    })
    .pipe(Effect.orDie);
  emit = rpc.events.emit("changed", {}).pipe(Effect.ignoreCause);
  const run: Run = {
    ctx,
    api: ctx.session.form,
    file,
    owned: new Set(),
    scope: yield* Scope.Scope,
    records,
    saves: saves(ctx),
    ships: sets,
    typed: new Map(),
    proofs: new Map(),
    before,
  };
  return run;
});

export default Plugin.define({
  id: "publish",
  effect: (ctx) =>
    Effect.gen(function* () {
      const run = yield* setup(ctx);
      const { file } = run;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          run.closed = true;
          for (const entry of run.owned) if (!entry.detached) yield* detach(run, entry);
        }),
      );
      yield* tidy.pipe(
        Effect.catchCause((cause) => Effect.logError("publish: old landing checkouts not removed", cause)),
        Effect.forkScoped,
      );
      yield* watch(run);
      yield* run.ships.sweep.pipe(Effect.repeat(Schedule.spaced("60 seconds")), Effect.forkIn(run.scope));
      for (const entry of offers.values()) {
        if (
          !entry.detached ||
          entry.sending ||
          entry.delivered ||
          entry.file !== file ||
          entry.directory !== ctx.location.directory ||
          entry.workspaceID !== ctx.location.workspaceID
        )
          continue;
        cancelDetach(entry);
        if (entry.owner instanceof Set) entry.owner.delete(entry);
        else entry.owner.owned.delete(entry);
        entry.owner = run;
        entry.withdrawal ??= Deferred.makeUnsafe();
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
      yield* resume(run).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("publish: sets unavailable", cause),
        ),
      );
      yield* ctx.session.hook("prompt", (event) => prompt(run, event));
      yield* ctx.tool.hook("execute.before", ({ tool, input }) =>
        tool !== "publish" || !Schema.is(Call)(input) || Option.isSome(exact(input))
          ? Effect.void
          : new Tool.Error({
              message: "Invalid publish input. Pass only the listed fields.",
            }),
      );
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "publish",
          description,
          input: Call,
          options: { codemode: false, permission: "question" },
          execute: execute(run),
        }),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
        shipping(sessionID)
          ? run.ships.drive(sessionID).pipe(Effect.forkIn(run.scope), Effect.asVoid)
          : idle(run, sessionID),
      );
    }),
});
