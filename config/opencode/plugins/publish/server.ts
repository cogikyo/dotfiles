import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Option, Schedule, Schema, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { approve, candidates, preflight, stale, turn, withdraw } from "../guard/release.ts";
import { located, opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { candidate, decide, form, guidance, Input, instructions, note } from "./offer.ts";

type Forms = SessionApi<unknown>["form"];
type Entry = {
  context: Tool.Context;
  input: Input;
  local?: ReturnType<typeof candidate>;
  busy: number;
  signal: Deferred.Deferred<Form.Answer | undefined>;
  owner: Set<Entry>;
  open: boolean;
  formID?: Form.ID;
};
type Run = { ctx: Plugin.Context; api: Forms; file: string; owned: Set<Entry> };

const OFFERS = Symbol.for("opencode.publish.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry> };
const offers = (host[OFFERS] ??= new Map());

const description = [
  "Ask the user to approve a push, deploy or post that needs their yes, such as a sensitive-repo push, a preview or production deploy, or an issue or PR comment.",
  "Give each effect's exact target and content; the user approves, holds or asks for changes to each one separately.",
  guidance,
  instructions,
  "Call it alone and end the turn. Approval covers that exact effect once; any change needs a new call.",
  "It runs nothing itself.",
].join(" ");

const QUEUED =
  "Queued Publish review. End the turn now. Nothing is approved until the user answers each effect. Do not ask a separate question or repeat the effects.";

const completed = `
  SELECT p.value AS part FROM session_v2 s JOIN session_message m ON m.session_id = s.id,
    json_each(${content("m")}) p
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.time_busy = ?2
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
    AND s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL
    AND m.id = ?3 AND m.type = 'assistant' AND json_extract(p.value, '$.id') = ?4
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id)
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND i.type NOT IN ('assistant', 'idle'))
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.seq >= m.seq AND i.type = 'assistant'
        AND json_extract(t.value, '$.type') = 'tool' AND (i.seq > m.seq OR t.key != p.key))`;

type Call = {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly state?: { readonly status: string; readonly input?: unknown; readonly metadata?: unknown };
};

const strict = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

function matches(entry: Entry, part: Call) {
  return (
    part.type === "tool" &&
    part.name === "publish" &&
    part.id === entry.context.id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, entry.input) &&
    (isDeepStrictEqual(part.state.metadata, { handoff: "publish" }) ||
      isDeepStrictEqual(part.state.metadata, { handoff: "publish", truncated: false }))
  );
}

export function awaiting(sessionID: string, busy: DateTime.Utc | number | undefined, messageID: string, part: Call) {
  const entry = offers.get(sessionID);
  return (
    !!entry &&
    !!busy &&
    entry.busy === (typeof busy === "number" ? busy : DateTime.toEpochMillis(busy)) &&
    entry.context.messageID === messageID &&
    matches(entry, part)
  );
}

function drop(entry: Entry) {
  const { sessionID } = entry.context;
  if (offers.get(sessionID) !== entry) return;
  offers.delete(sessionID);
  if (entry.local && candidates.get(sessionID) === entry.local) candidates.delete(sessionID);
  entry.owner.delete(entry);
  Deferred.doneUnsafe(entry.signal, Effect.succeed(undefined));
  return true;
}

function valid({ file }: Run, entry: Entry) {
  const { sessionID, messageID, id } = entry.context;
  if (offers.get(sessionID) !== entry) return false;
  const rows = opened(file, (db) =>
    db.query<{ part: string }, [string, number, string, string]>(completed).all(sessionID, entry.busy, messageID, id),
  );
  return rows.length === 1 && matches(entry, JSON.parse(rows[0].part));
}

const handoff = Effect.fn("publish.handoff")(function* (run: Run, entry: Entry, reason: string, resume: boolean) {
  if (!drop(entry) || !entry.local) return;
  const { branch, tip } = entry.local;
  yield* run.ctx.session
    .synthetic({
      sessionID: entry.context.sessionID,
      description: "Local plugin review withdrawn",
      text: `Publish review withdrawn for ${branch} at ${tip}. ${reason} No approval was delivered. Recheck master and the topic. Do not land or repeat this offer. If master moved, the work is still in scope and the user has not stopped, held or dismissed it, you may rebase, rerun checks and offer the new revision for fresh approval.`,
      resume,
      metadata: { source: "publish", state: "rejected", callID: entry.context.id },
    })
    .pipe(Effect.catchCause((cause) => Effect.logError("publish: handoff failed", cause)));
}, Effect.uninterruptible);

const interrupted = (run: Run, entry: Entry) =>
  handoff(
    run,
    entry,
    "The review was interrupted or the plugin reloaded.",
    !!entry.local && !Deferred.isDoneUnsafe(entry.signal) && valid(run, entry),
  );

const withdrawn = [
  "session.execution.failed",
  "session.execution.interrupted",
  "session.moved",
  "session.archived",
  "session.deleted",
] as const;
const withdrawal = new Set<string>(withdrawn);
const closed = new Set(["session.archived", "session.deleted"]);

function reply(entry: Entry, id: string, answer?: Form.Answer) {
  if (entry.formID !== id) return;
  if (!answer) drop(entry);
  else Deferred.doneUnsafe(entry.signal, Effect.succeed(structuredClone(answer)));
}

const watch = (run: Run) =>
  run.ctx.event
    .subscribe({
      types: ["form.replied", "form.cancelled", "session.execution.started", "session.inbox.enqueued", ...withdrawn],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const { sessionID } = event.data;
          const user = event.type === "session.inbox.enqueued" && event.data.item?.type === "user";
          if (withdrawal.has(event.type) || user) withdraw(sessionID);
          const entry = offers.get(sessionID);
          if (entry?.owner !== run.owned || (event.type === "session.archived" && !entry.local)) return;
          if (event.type === "form.replied") return reply(entry, event.data.id, event.data.answer);
          if (event.type === "form.cancelled") return reply(entry, event.data.id);
          if (
            closed.has(event.type) ||
            (event.type === "session.execution.interrupted" && event.data.reason === "user")
          ) {
            drop(entry);
            return;
          }
          yield* handoff(run, entry, "The session changed while the review was waiting.", false);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

const moved = Effect.fn("publish.moved")(function* (
  local: NonNullable<Entry["local"]>,
  review?: { run: Run; entry: Entry; info: Form.Info },
) {
  while (true) {
    yield* Effect.sleep("15 seconds");
    if (review) {
      const { run, entry, info } = review;
      const { sessionID } = entry.context;
      const { state } = yield* run.api.get({ sessionID, formID: info.id });
      if (state.status === "cancelled") {
        drop(entry);
        return;
      }
      if (state.status !== "pending" || !valid(run, entry) || ineligible(yield* run.ctx.session.get({ sessionID })))
        return "The pending review could not be confirmed.";
    }
    const reason = yield* stale(local);
    if (reason) return reason;
  }
});

const answer = Effect.fn("publish.answer")(function* (run: Run, entry: Entry, info: Form.Info) {
  const { api } = run;
  const { sessionID } = entry.context;
  const response = yield* entry.local
    ? Effect.raceFirst(Deferred.await(entry.signal), moved(entry.local, { run, entry, info }))
    : Deferred.await(entry.signal);
  if (typeof response === "string") return yield* handoff(run, entry, response, valid(run, entry));
  if (!response || offers.get(sessionID) !== entry) return;
  const { state, ...stored } = yield* api.get({ sessionID, formID: info.id }).pipe(
    Effect.repeat({
      while: (detail) => detail.state.status === "pending",
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
  );
  if (state.status !== "answered" || !isDeepStrictEqual(response, state.answer) || !isDeepStrictEqual(info, stored))
    return yield* Effect.logWarning("publish: reply disagrees with stored form", { sessionID, formID: info.id });
  return response;
});

const settle = Effect.fn("publish.settle")(function* (run: Run, entry: Entry, info: Form.Info) {
  const { ctx } = run;
  const { sessionID, id: callID } = entry.context;
  const response = yield* answer(run, entry, info);
  if (!response) return;
  const decisions = decide(entry.input, info.id, response);
  const local = entry.local && decisions?.[entry.local.index].kind === "approved" ? entry.local : undefined;
  const reason = local && (yield* stale(local));
  if (ineligible(yield* ctx.session.get({ sessionID })) || !valid(run, entry)) return;
  drop(entry);
  const metadata = { source: "publish", formID: info.id, callID };
  if (!decisions)
    return yield* ctx.session.synthetic({
      sessionID,
      description: "Publish not approved: incomplete answer",
      text: "Publish not approved: the answer did not decide every effect. Nothing ran. Offer again only if the user still wants it.",
      resume: false,
      metadata: { ...metadata, state: "rejected" },
    });
  const grant = local && !reason ? approve(sessionID, info.id, local) : undefined;
  const landing = grant ?? (local && { index: local.index, step: `${reason} Do not land. This approval is spent.` });
  const { decisions: kinds, ...result } = note(entry.input, decisions, info.id, landing);
  const send = ctx.session.synthetic({
    sessionID,
    ...result,
    metadata: { ...metadata, state: "answered", decisions: kinds },
  });
  if (!grant || !local) return yield* send;
  yield* send.pipe(
    Effect.andThen(Effect.raceFirst(grant.wait, Effect.raceFirst(ctx.session.wait({ sessionID }), moved(local)))),
    Effect.ensuring(
      Effect.suspend(() => {
        if (!grant.close()) return Effect.void;
        return ctx.session
          .synthetic({
            sessionID,
            description: "Local landing not attempted",
            text: `The landing turn for ${local.branch} at ${local.tip} ended without a matching attempt. The approval from ${info.id} is no longer usable. Do not run or repeat that command. Verify local state before continuing; do not automatically re-offer.`,
            resume: false,
            metadata: { ...metadata, state: "unused" },
          })
          .pipe(Effect.catchCause((cause) => Effect.logError("publish: landing handoff failed", cause)));
      }),
    ),
  );
});

const ask = Effect.fn("publish.ask")(function* (run: Run, entry: Entry) {
  const { api } = run;
  const { sessionID } = entry.context;
  if (offers.get(sessionID) !== entry) return;
  const reason = entry.local && (yield* stale(entry.local));
  if (ineligible(yield* run.ctx.session.get({ sessionID })) || !valid(run, entry)) return;
  if (reason) return yield* handoff(run, entry, reason, true);
  const info = form(entry.context, entry.input);
  entry.formID = info.id;
  yield* Effect.acquireUseRelease(
    api.create(structuredClone(info)),
    (created) =>
      isDeepStrictEqual(info, created) && valid(run, entry)
        ? settle(run, entry, info).pipe(Effect.asVoid)
        : Effect.void,
    () => {
      entry.formID = undefined;
      return api.cancel({ sessionID, formID: info.id }).pipe(Effect.ignore);
    },
  );
});

const review = Effect.fn("publish.review")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  yield* run.ctx.session.wait({ sessionID });
  if (!entry.local) return yield* ask(run, entry);
  yield* turn.withPermit(ask(run, entry));
});

const queue = (run: Run) =>
  Effect.fn("publish.queue")(function* (input: Input, context: Tool.Context) {
    const { sessionID } = context;
    const session = yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie);
    const { busy, idle } = session.time;
    if (
      context.agent !== "collab" ||
      ineligible(session) ||
      !busy ||
      (idle && DateTime.toEpochMillis(idle) >= DateTime.toEpochMillis(busy))
    )
      return yield* new Tool.Error({ message: "Only a running top-level Collab can offer Publish." });
    const local = candidate(input);
    if (local) {
      if (session.location.workspaceID)
        return yield* new Tool.Error({ message: "Only a local session can offer this landing." });
      const reason = (yield* stale(local)) ?? (yield* preflight(local));
      if (reason) return yield* new Tool.Error({ message: reason });
    }
    const signal = yield* Deferred.make<Form.Answer | undefined>();
    if (offers.has(sessionID)) return yield* new Tool.Error({ message: "A Publish offer is already pending." });
    if (local) candidates.set(sessionID, local);
    const entry: Entry = {
      context,
      input,
      local,
      busy: DateTime.toEpochMillis(busy),
      signal,
      owner: run.owned,
      open: false,
    };
    offers.set(sessionID, entry);
    run.owned.add(entry);
    const message = local
      ? `${QUEUED} Local plugin reviews take turns. If approved, use only the supplied landing command in the execution following approval.`
      : QUEUED;
    return { content: message, metadata: { handoff: "publish" } };
  });

export default Plugin.define({
  id: "publish",
  effect: (ctx) =>
    Effect.gen(function* () {
      if (!forms(ctx.session)) return yield* Effect.die(new Error("Publish requires session forms."));
      const run: Run = { ctx, api: ctx.session.form, file: located(ctx.app.channel), owned: new Set() };
      const scope = yield* Scope.Scope;
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...run.owned], (entry) => interrupted(run, entry), { discard: true }),
      );
      yield* watch(run);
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
          input: Input,
          options: { codemode: false, permission: "question" },
          execute: queue(run),
        }),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
        Effect.gen(function* () {
          const entry = offers.get(sessionID);
          if (!entry || entry.owner !== run.owned || entry.open) return;
          entry.open = true;
          yield* review(run, entry).pipe(
            Effect.ensuring(Effect.suspend(() => interrupted(run, entry))),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logError("publish: review failed", { sessionID, cause }),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }),
      );
    }),
});
