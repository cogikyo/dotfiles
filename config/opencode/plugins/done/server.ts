import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Exit, Option, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { exists, git, ref as branchRef, type Target } from "../cleanup/git.ts";
import { copies, kept as retained, live as outstanding, pending as handoff } from "../cleanup/owners.ts";
import { tool as cleanupTool, guardReleases } from "../cleanup/tool.ts";
import { sessionTopics } from "../commons/keeper.ts";
import { atCall, follows, protect } from "../mail/admission.ts";
import { located } from "../mail/store.ts";
import { active as assignment, leads, maintainer } from "../sessions/roles.ts";
import { choice, closes, form, Input, summaryProblem } from "./offer.ts";
import { keep, kept, type Offer as Opened, premature, readback, register, system, withdraw } from "./outcome.ts";
import {
  cancelDetach,
  type Detached,
  detachFiber,
  disabled,
  formGone,
  type Inventory,
  sameLocation,
  shutdown,
  snapshot,
  swapped,
  tick,
} from "./reload.ts";
import { resources, track } from "./resources.ts";
import { binding, type Offer, ready, settle } from "./settle.ts";
import { asSent, cleanupNote, confirmed, first, ineligible, members, overseer, source, valid } from "./state.ts";

type Forms = SessionApi<unknown>["form"];
type Run = {
  ctx: Plugin.Context;
  api: Forms;
  file: string;
  pending: Map<string, Entry>;
  scope: Scope.Scope;
  heard: Map<Form.ID, Opened["events"]>;
  before: Inventory;
};
type Entry = Offer & {
  owner: Run;
  location: { directory: string; workspaceID?: string };
  sequence: number;
  release: () => void;
  cleanup: ReturnType<typeof confirmed>;
  idle: Deferred.Deferred<boolean>;
  stop: Deferred.Deferred<string>;
  open?: { info: Form.Info; signal: Deferred.Deferred<Form.Answer | undefined>; events: Opened["events"] };
  failed?: Form.ID;
  acting?: boolean;
  detached?: Detached;
};

const OFFERS = Symbol.for("opencode.done.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Run["pending"]> };
const offers = (host[OFFERS] ??= new Map());

function current(run: Run, entry: Entry) {
  return (
    entry.owner === run &&
    run.pending.get(entry.context.sessionID) === entry &&
    !entry.detached &&
    !Deferred.isDoneUnsafe(entry.stop)
  );
}

const consent = Effect.fn("done.consent")(function* (
  api: Forms,
  file: string,
  context: Tool.Context,
  note = cleanupNote(file, context),
) {
  if (!note) return;
  const { sessionID } = context;
  const detail = yield* api.get({ sessionID, formID: note.formID }).pipe(Effect.option);
  if (Option.isSome(detail)) return confirmed(file, sessionID, note, detail.value);
});

const requested = Effect.fn("done.requested")(function* (run: Run, sessionID: string, row: ReturnType<typeof source>) {
  if (row.human) return true;
  for (const letter of row.letters) {
    const by = overseer(run.file, sessionID, letter);
    if (!by) continue;
    const sender = yield* run.ctx.session.get({ sessionID: Session.ID.make(by) }).pipe(Effect.option);
    if (Option.isSome(sender) && leads(sender.value)) return true;
  }
  return false;
});

const decisions =
  "Is there a suggestion, finding or choice Cullyn hasn't answered? If so, ask him with `questions`. If not, call `done` again.";

async function present({ repo, branch, checkout }: Target) {
  if (!exists(repo)) return false;
  if (checkout && exists(checkout)) return true;
  if (!exists(`${repo}/.git`)) return false;
  try {
    await git(repo, "show-ref", "--exists", branchRef(branch));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 2) return false;
    throw error;
  }
}

async function checkCopies(file: string, owner: string) {
  const owned = copies(file).filter(
    (item) => item.owner === owner && outstanding(item) && !retained(item) && !item.release?.to && !handoff(item),
  );
  const here = await Promise.all(owned.map(({ target }) => present(target)));
  const remaining = owned.filter((_, index) => here[index]);
  if (!remaining.length) return;
  throw new Error(
    [
      "Release these copies before closing:",
      ...remaining.map(
        ({ id, target }) => `${id}: ${target.branch} (${target.checkout ?? `branch only in ${target.repo}`})`,
      ),
      'Inspect then use cleanup({ action: "release" }) for merged work. For unique drafts to drop, release for a Cleanup: preview and use recommend: "cleanup". Otherwise handoff, or keep only if Cullyn asked.',
    ].join("\n"),
  );
}

const queue = (run: Run) =>
  Effect.fn("done.queue")(function* (input: Input, context: Tool.Context) {
    const { ctx, file, pending } = run;
    const { sessionID } = context;
    const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie);
    if (session.parentID || context.agent !== "collab")
      return yield* new Tool.Error({ message: "Only top-level Collab can offer Done." });
    if (ineligible(session)) return yield* new Tool.Error({ message: "Done needs an open, unparked session." });
    if (
      !session.time.busy ||
      (session.time.idle && DateTime.toEpochMillis(session.time.idle) >= DateTime.toEpochMillis(session.time.busy))
    )
      return yield* new Tool.Error({ message: "Done needs a running turn." });
    const busy = DateTime.toEpochMillis(session.time.busy);
    if (!asSent(file, context, input))
      return yield* new Tool.Error({ message: "Call done again with only recommend, flags and summary." });
    const problem = summaryProblem(input.summary);
    if (problem) return yield* new Tool.Error({ message: problem });
    const row = source(file, context);
    const proof = row.note && (yield* consent(run.api, file, context, row.note));
    if (!(row.note?.state === "cleanup" && proof) && (closes(input.recommend) || input.recommend === "cleanup")) {
      const topics = yield* Effect.tryPromise((signal) => sessionTopics(file, sessionID, signal)).pipe(
        Effect.timeout("1 second"),
        Effect.catch((error) =>
          Effect.logWarning("done: couldn't check kept topics", {
            sessionID,
            error: error.cause instanceof Error ? error.cause.message : error.message,
          }),
        ),
      );
      if (topics?.keeping.length)
        return yield* new Tool.Error({
          message: `This session still keeps: ${topics.keeping.map(({ name }) => name).join(", ")}. First hand each over with tools.opencode.board({ keep: { name, to } }) or close it with board({ clear: name }).`,
        });
    }
    if (maintainer(assignment(session)) && !proof && !(yield* requested(run, sessionID, row)))
      return yield* new Tool.Error({
        message: "Maintainers stay open unless Cullyn or an overseeing Owner or PM asks for Done.",
      });
    if (!proof && !row.direct && first(file, context, row.seq)) {
      const reminder = (yield* premature(ctx, sessionID))
        ? "Cullyn picked Continue working last time. That offer came too early. What was still open then? "
        : "";
      return { content: reminder + decisions };
    }
    const attached = yield* binding(ctx, sessionID).pipe(
      Effect.mapError(() => new Tool.Error({ message: "Could not check the session's artifact." })),
    );
    const cleanup = input.recommend === "closed" ? yield* consent(run.api, file, context) : undefined;
    const tree = members(file, sessionID, busy);
    if (tree.some((member) => member.active))
      return yield* new Tool.Error({
        message: "Done must wait. Finish active jobs and lanes and handle pending input first.",
      });
    const note = yield* resources(ctx, sessionID, tree);
    yield* Effect.tryPromise({
      try: async () => {
        if (closes(input.recommend)) await checkCopies(file, sessionID);
        if (pending.has(sessionID)) throw new Error("Done is already pending.");
        const offer: Entry = {
          owner: run,
          location: session.location,
          context,
          input,
          busy,
          binding: attached,
          tree,
          cleanup,
          sequence: atCall(file, context).sequence,
          idle: Deferred.makeUnsafe(),
          stop: Deferred.makeUnsafe(),
          release: protect(sessionID, "Finished"),
        };
        pending.set(sessionID, offer);
        return offer;
      },
      catch: (error) => new Tool.Error({ message: error instanceof Error ? error.message : "Done was not offered." }),
    }).pipe(
      Effect.flatMap((entry) => start(run, entry, open(run, entry)).pipe(Effect.onError(() => finish(run, entry)))),
      Effect.uninterruptible,
    );
    const action = cleanup
      ? "Cleanup confirmed. Queued to close at idle without another offer."
      : "Queued a Finished form.";
    const content = [`${action} Write your final reply and end the turn.`, note].filter(Boolean).join("\n");
    return { content, metadata: { handoff: "done" } };
  });

const close = Effect.fn("done.close")(
  function* (run: Run, entry: Entry, { info, signal, events }: NonNullable<Entry["open"]>) {
    const offer: Opened = { ctx: run.ctx, api: run.api, context: entry.context, info, events };
    const replied = Deferred.isDoneUnsafe(signal);
    const reply = replied ? yield* Deferred.await(signal) : undefined;
    if (replied && (!reply || kept(reply))) return yield* keep(offer, reply);
    const ref = { sessionID: info.sessionID, formID: info.id };
    const { state, ...stored } = yield* run.api.get(ref);
    if (!isDeepStrictEqual(info, stored)) return;
    if (state.status === "answered" && !replied) return yield* keep(offer, state.answer);
    if (state.status !== "pending") return;
    if (replied) return yield* run.api.cancel(ref);
    const stop = Deferred.isDoneUnsafe(entry.stop) ? yield* Deferred.await(entry.stop) : undefined;
    yield* system(stop) ? withdraw(offer, stop) : run.api.cancel(ref);
  },
  (effect, run, _entry, { info }) => effect.pipe(Effect.ensuring(Effect.sync(() => run.heard.delete(info.id)))),
);

const finish = Effect.fn("done.release")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (entry.owner !== run || run.pending.get(sessionID) !== entry) return;
  cancelDetach(entry);
  run.pending.delete(sessionID);
  const ended = entry.open ? close(run, entry, entry.open).pipe(Effect.ignore) : Effect.void;
  yield* ended.pipe(Effect.ensuring(Effect.sync(entry.release)));
}, Effect.uninterruptible);

const detach = Effect.fn("done.detach")(function* (run: Run, entry: Entry) {
  if (entry.owner !== run || entry.detached) return;
  if (!current(run, entry) || entry.acting) return yield* finish(run, entry);
  const shown = entry.open;
  const owned = () => entry.owner === run;
  const fail = (cause: Cause.Cause<unknown>) =>
    Effect.logError("done: detached cleanup failed", { sessionID: entry.context.sessionID, cause });
  if (!shown) return yield* detachFiber(entry, owned, tick(5000), () => finish(run, entry), fail);
  const before = yield* snapshot(run.ctx);
  if (disabled(before, "done")) return yield* finish(run, entry);
  const wait = Effect.raceAllFirst([swapped(run.ctx, before), formGone(run.api, shown.info), shutdown(run.ctx)]);
  yield* detachFiber(entry, owned, wait, () => finish(run, entry), fail);
});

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
        "session.deleted",
      ],
    })
    .pipe(
      Stream.runForEach((event) => {
        const { sessionID } = event.data;
        if (event.type === "form.replied" || event.type === "form.cancelled")
          run.heard.get(event.data.id)?.push(event.type);
        const entry = run.pending.get(sessionID);
        if (!entry || !current(run, entry)) return Effect.void;
        if (event.type === "form.replied" || event.type === "form.cancelled") {
          if (event.data.id !== entry.open?.info.id) return Effect.void;
          return Deferred.succeed(entry.open.signal, event.type === "form.replied" ? event.data.answer : undefined);
        }
        if (!follows(event, entry.sequence)) return Effect.void;
        if (event.type === "session.execution.succeeded") return Deferred.succeed(entry.idle, false);
        return Deferred.succeed(entry.stop, event.type);
      }),
      Effect.forkScoped({ startImmediately: true }),
    );

const stopped = Effect.fn("done.stopped")(function* (run: Run, entry: Entry, formID: Form.ID, text: string) {
  const { sessionID, id: callID } = entry.context;
  yield* run.ctx.session.wait({ sessionID });
  if (!current(run, entry) || !valid(run.file, entry, true)) return;
  entry.acting = true;
  yield* run.ctx.session.synthetic({
    sessionID,
    text,
    description: text,
    resume: false,
    metadata: { source: "done", state: "withdrawn", formID, callID },
  });
});

const failed = (run: Run, entry: Entry, formID: Form.ID) =>
  stopped(run, entry, formID, "Done could not open the form. The session stays open.");

const answer = Effect.fn("done.answer")(function* (
  run: Run,
  entry: Entry,
  { info, signal }: NonNullable<Entry["open"]>,
) {
  const { sessionID } = entry.context;
  const selected = choice(yield* Deferred.await(signal));
  if (!current(run, entry)) return;
  yield* run.ctx.session.wait({ sessionID });
  if (!current(run, entry)) return;
  const { state, ...stored } = yield* readback(run.api, info);
  if (selected === "keep") return;
  if (state.status === "pending")
    return yield* stopped(run, entry, info.id, "Done could not confirm the answer. The session stays open.");
  if (state.status !== "answered" || choice(state.answer) !== selected || !isDeepStrictEqual(info, stored))
    return yield* Effect.logWarning("done: reply disagrees with stored form", { sessionID, formID: info.id });
  return selected;
});

const open = Effect.fn("done.open")(function* (run: Run, entry: Entry) {
  const { ctx, file, api } = run;
  const { sessionID } = entry.context;
  const background = yield* Deferred.await(entry.idle);
  const live = () => current(run, entry);
  const active = () => live() && (valid(file, entry, false) || valid(file, entry, true));
  if (!active()) return;
  const offer = { ctx, file, offer: entry, current: live };
  if (!entry.open) {
    const info = form(entry.context, entry.input);
    const blocked = yield* ready(ctx, file, sessionID, { busy: entry.busy, background });
    if (!active()) return;
    if (blocked) return yield* stopped(run, entry, info.id, `Done withheld: ${blocked}`);
    if (entry.cleanup) {
      yield* ctx.session.wait({ sessionID });
      if (!live() || !valid(file, entry, true)) return;
      const proof = yield* consent(api, file, entry.context);
      if (!live() || !valid(file, entry, true)) return;
      if (proof && isDeepStrictEqual(proof, entry.cleanup)) {
        entry.acting = true;
        return yield* Effect.uninterruptible(settle({ ...offer, cleanup: proof }, proof.formID, "closed"));
      }
    }
    entry.open = { info, signal: Deferred.makeUnsafe(), events: [] };
    run.heard.set(info.id, entry.open.events);
    yield* api.create(structuredClone(info)).pipe(
      Effect.uninterruptible,
      Effect.tapError(() => {
        entry.open = undefined;
        run.heard.delete(info.id);
        entry.failed = info.id;
        return failed(run, entry, info.id);
      }),
    );
  }
  const selected = yield* answer(run, entry, entry.open);
  if (!selected || !live()) return;
  entry.acting = true;
  const result = settle(offer, entry.open.info.id, selected);
  yield* closes(selected) ? Effect.uninterruptible(result) : result;
});

const resume = Effect.fn("done.resume")(function* (run: Run, entry: Entry) {
  yield* swapped(run.ctx, run.before);
  const { sessionID } = entry.context;
  const session = yield* run.ctx.session.get({ sessionID }).pipe(Effect.option);
  if (Option.isNone(session) || ineligible(session.value) || !sameLocation(session.value.location, entry.location))
    return;
  if (valid(run.file, entry, true)) yield* Deferred.succeed(entry.idle, false);
  else if (!valid(run.file, entry, false)) return;
  if (entry.failed) return yield* failed(run, entry, entry.failed);
  if (entry.open) {
    const { info, signal } = entry.open;
    const cached = yield* readback(run.api, info).pipe(Effect.option);
    if (Option.isNone(cached)) return;
    const { state, ...stored } = cached.value;
    if (!isDeepStrictEqual(info, stored) || state.status === "cancelled") return;
    if (state.status === "answered") yield* Deferred.succeed(signal, state.answer);
  }
  yield* open(run, entry);
});

function start(run: Run, entry: Entry, work: Effect.Effect<void, unknown>) {
  return Effect.raceFirst(work, Deferred.await(entry.stop)).pipe(
    Effect.interruptible,
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? detach(run, entry) : finish(run, entry),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("done: form failed", { sessionID: entry.context.sessionID, cause }),
    ),
    Effect.forkIn(run.scope, { startImmediately: true }),
    Effect.flatMap((fiber) => {
      const exit = fiber.pollUnsafe();
      return exit && Exit.isFailure(exit)
        ? new Tool.Error({ message: "Done reloaded before the offer was queued." })
        : Effect.void;
    }),
  );
}

export default Plugin.define({
  id: "done",
  effect: (ctx) =>
    Effect.gen(function* () {
      const file = located(ctx.app.channel);
      const before = yield* snapshot(ctx);
      const pending: Run["pending"] = offers.get(file) ?? new Map();
      offers.set(file, pending);
      const run: Run = {
        ctx,
        file,
        api: ctx.session.form,
        scope: yield* Scope.Scope,
        pending,
        heard: new Map(),
        before,
      };
      yield* Effect.addFinalizer(() =>
        Effect.forEach(pending.values(), (entry) => detach(run, entry), { discard: true }),
      );
      yield* watch(run);
      yield* track(ctx);
      yield* register(ctx);
      yield* guardReleases(ctx);
      yield* ctx.tool.transform((editor) => {
        editor.add(cleanupTool(ctx, file, (context) => consent(run.api, file, context)));
        editor.add({
          name: "done",
          description:
            "Offer Finished after reviewing commits, worktrees and scratch. Shape summary as a 1-sentence bold lead, short `- ` bullets for caveats/gaps, and a separate 1–2 sentence cleanup line with bold size (<=700 chars outside `Cleanup:` previews; omit raw `/tmp` folder lists unless unique). Maintainers need a request from Cullyn or their overseeing Owner or PM. Recommend keep with a concrete reason in summary. Cleanup and Double-check resume here; Retro closes and starts a fresh review in ~/dotfiles unless REFUSALS protects this session. Use issues to suggest a retro. After Cleanup, recommend closed in the same turn to close without another offer.",
          input: Input,
          options: { codemode: false, permission: "question" },
          execute: queue(run),
        });
      });
      yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) =>
        Effect.sync(() => {
          const entry = pending.get(sessionID);
          if (entry && current(run, entry)) Deferred.doneUnsafe(entry.idle, Effect.succeed(background.length > 0));
        }),
      );
      for (const entry of pending.values()) {
        if (!entry.detached || entry.acting || !sameLocation(entry.owner.ctx.location, ctx.location)) continue;
        cancelDetach(entry);
        entry.owner = run;
        if (entry.open) run.heard.set(entry.open.info.id, entry.open.events);
        yield* start(run, entry, resume(run, entry)).pipe(
          Effect.catch(() => detach(run, entry)),
          Effect.uninterruptible,
        );
      }
    }),
});
