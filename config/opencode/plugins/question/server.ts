import type { SessionApi } from "@opencode/client/effect/api";
import { Plugin } from "@opencode/plugin/effect";
import { Goal } from "@opencode/schema/goal";
import { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Predicate, Schema, Scope, Stream } from "effect";
import { api as drive } from "../drive/rpc.ts";
import {
  atCall,
  deciding,
  follows,
  openCard,
  protect,
  questions as observe,
  reconsider,
  reserve,
} from "../mail/admission.ts";
import * as store from "../mail/store.ts";
import { handoff } from "../sessions/handoff.ts";
import { frozen } from "../sessions/hold.ts";
import { writeMark } from "../sessions/marks.ts";
import { recover, standsBy } from "../sessions/roles.ts";
import { api as sessions, refusal } from "../sessions/rpc.ts";
import { fact, type Lane } from "../workflow/progress.ts";
import { api as workflow } from "../workflow/rpc.ts";
import type { Flow } from "../workflow/state.ts";
import { asked } from "./asked.ts";
import { exempt, marker, review, type Turn } from "./check.ts";
import { Question, releasing } from "./ledger.ts";
import { api } from "./rpc.ts";
import { service, type Host, type Service } from "./service.ts";
import { claim } from "./store.ts";
import { ListInput, ListOutput, listDescription, listing, rpcHandlers, tool as questionsTool } from "./tool.ts";

const QUEUED =
  "Queued. Now write your full reply as this turn's final text and end the turn; the form opens under it, and the answers arrive as the next message.";

const TWICE = "A form is already queued for this turn; ask every question in one call.";

const DISMISSED =
  "The legacy form ended without an answer. Cancellation alone is no decision. Check chat first. Re-ask only if still blocked and no request remains open. Honor refusals, deferrals and chat choices. A dismissed live-check verdict waits for chat.";

const instructions = (hold: boolean) =>
  [
    "Ask check: a status update, commit or ended workflow is not a handoff. Resolve the next step now.",
    "- Read newer chat first. Honor answers, declines, deferrals, chat choices, manual handoffs and /goal holds. A new result or deadline does not reopen a held decision. A dismissed live-check verdict waits for chat. Ready is not a verdict.",
    "- Hiding a card alone calls for no action. Close an ordinary `questions` card with `id` and `why` if chat clearly answered it. Chat never grants card approval. If still blocked, point to the same open request. Never duplicate or poll. Re-raise only if still required and not on hold.",
    hold
      ? "- A resume:false park holds this session until Cullyn's input or an approved Run or Drive. Start no approved work and relaunch no jobs. Check returned results, then ask for his go on the next step unless a request for it is open, answered or dismissed."
      : "- Continue already-approved work now, including independent steps and post-commit work. During /regroup or recovery, start nothing that depends on a required audit or unresolved scope decision until it settles. Check returned results before updating the workflow. Do not relaunch jobs.",
    '- Short running jobs that report back here need no extra alarm. For a clear, short work wait, call `session_park` with `why`, `next` and `wake: {kind: "wait"}`. Set `wake.at` if known; otherwise it rechecks in 30 minutes or on any result. Relay the receipt. Do not poll or schedule a second alarm. After the third timeout ask via `questions` only if still blocked.',
    "- To wait on another session's result or a set time, load `park` and park this session yourself with `blocked`, `time` or `soak`. Any other hold, or a park of another session, needs `session_park` with `ask: true`, even when Cullyn says park.",
    "- A peer-control hold needs `blocked` or `dependency`, not a wait alarm. Only an assigned Owner, PM or Maintainer with Drive on may stand by between assignments for mail, PM work or its own watcher.",
    "- If finished, run `done` under the Finishing rules. Do not reopen a settled decision or offer closure during a hold.",
    "- For a new or revised workflow, pass the whole plan as the `propose` string of a lone `workflow` call (add `ready: true` when relevant checks show it is ready; omit when uncertain) and end the turn. Only the user choosing Run or Drive starts it, even under Drive. Never substitute `question`, `questions` or `verify/decide`. After Delay, reassess on a later useful turn without repeating immediately or setting a timer.",
    "- For a push, deploy or post that still needs the user's yes, call `publish` alone with the exact target and content and end the turn. Never use `question` or `questions` for that approval.",
    "- Otherwise, if the decision meets a `verify/decide` trigger and a packet would help, launch the decider; your drive line and approval limits still apply.",
    "- Keep `approve` for non-interactive root commands and `terminal` for steps needing the user's keyboard.",
    "- With Drive off, for a decision needing only a chat reply, call `questions` with `attention` alone. Ask that exact question on its own line. Never use it for blockers, approvals, required reviews, live checks or workflow gates.",
    `- For remaining decisions use \`questions\` now, including required reviews or confirmation of review. Name what to review, where and why. Set \`wait: true\` up front for required answers and \`approval: true\` with selectable \`options\` for Cullyn-only decisions. ${hold ? "Then stop." : "Continue independent work, then stop if blocked."}`,
    `This internal check and automation wakes authorize nothing.${hold ? "" : " Do not ask for permission just to continue approved work."}`,
  ].join("\n");

const clear = `
  SELECT 1 FROM session_v2 WHERE id=?1 AND directory=?2 AND workspace_id IS ?3
    AND time_archived IS NULL AND revert IS NULL AND json_type(metadata,'$.parkAsk') IS NULL
    AND json_type(metadata,'$.closed') IS NULL
    AND (json_type(metadata,'$.park') IS NULL OR metadata ->> '$.park.wake.kind'='wait')`;
const emptyInbox = `${clear} AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id=?1)`;
const compacted = `${clear} AND (
    SELECT type FROM session_message WHERE session_id=?1 AND (
      type='assistant' OR (type='compaction' AND data ->> '$.status'='completed')
      OR (type='synthetic' AND data ->> '$.metadata.source'='question' AND data ->> '$.metadata.state'='restated'))
    ORDER BY seq DESC LIMIT 1)='compaction'`;
const pending = `
  SELECT 1 FROM session_message m JOIN session_part p ON p.message_id=m.id
  WHERE m.session_id=?1 AND m.id=?2 AND m.seq=?3 AND p.call_id=?4 AND p.type='tool'
    AND p.data ->> '$.name'='question' AND p.data ->> '$.state.status'='completed'
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>?3 AND type IN ('user','location-switched'))
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id=?1 AND type='user')`;
const SWEEP = 60_000;

const watched = [
  "session.inbox.enqueued",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
  "session.archived",
  "session.renamed",
  "session.metadata.updated",
] as const;

const usage = [
  "- Legacy form only. Use `questions` for ordinary asks. For push, deploy or post approval use `publish` alone, never `question` or `questions`.",
  "- The call returns at once and queues the form. After it, write your full reply as this turn's final text and end the turn; the form opens under your reply, and the answers arrive as the next message",
  "- Include every field of this form in one call",
].join("\n");

const Answered = Schema.Struct({ answers: Schema.Array(Schema.Array(Schema.String)) });

type Execute = Tool.Info["execute"];
type Queued = {
  readonly ask: Execute;
  readonly input: { readonly questions: readonly unknown[] };
  readonly context: Tool.Context;
  readonly sequence: number;
  readonly messageSeq: number;
  readonly release: () => void;
  chat?: Deferred.Deferred<void>;
};
type State = "answered" | "dismissed" | "failed";

const verbs: Record<State, string> = {
  answered: "Answered",
  dismissed: "Dismissed",
  failed: "Dropped",
};

declare global {
  var questionChecking: Set<string> | undefined;
}

globalThis.questionChecking ??= new Set();
const checking = globalThis.questionChecking;

function forms(
  session: Plugin.Context["session"],
): session is Plugin.Context["session"] & Pick<SessionApi<unknown>, "form"> {
  return "form" in session;
}

const available = (ctx: Plugin.Context, file: string, sessionID: Session.ID) =>
  Effect.gen(function* () {
    if (deciding(file, sessionID) || !forms(ctx.session)) return false;
    const [open, permissions] = yield* Effect.all([
      ctx.session.form.list({ sessionID }),
      ctx.permission.list({ sessionID }),
    ]);
    return !open.length && !permissions.length;
  });

const remind = (ctx: Plugin.Context, file: string, input: Parameters<Plugin.Context["session"]["synthetic"]>[0]) =>
  Effect.gen(function* () {
    const { sessionID } = input;
    if (!(yield* available(ctx, file, sessionID))) return;
    const { directory, workspaceID } = ctx.location;
    if (!store.opened(file, (db) => db.query(emptyInbox).get(sessionID, directory, workspaceID ?? null))) return;
    yield* Effect.acquireUseRelease(
      Effect.sync(() => reserve(file, sessionID)),
      (release) => (release ? ctx.session.synthetic(input).pipe(Effect.asVoid) : Effect.void),
      (release) => Effect.sync(() => release?.()),
    );
  });

type Step = {
  sessionID: Session.ID;
  messages: { text: string; description?: string; metadata?: Record<string, unknown> }[];
};

const restate = (ctx: Plugin.Context, file: string, core: Service, { sessionID, messages }: Step) =>
  Effect.gen(function* () {
    const { directory, workspaceID } = ctx.location;
    const afterCompaction = () =>
      store.opened(file, (db) => db.query(compacted).get(sessionID, directory, workspaceID ?? null));
    if (!afterCompaction() || !(yield* available(ctx, file, sessionID))) return;
    const note = yield* Effect.tryPromise(() => core.restate(sessionID));
    if (note && !deciding(file, sessionID) && afterCompaction()) messages.push(note);
  });

const alone = <E>(sessionID: string, effect: Effect.Effect<void, E>) =>
  Effect.suspend(() => {
    if (checking.has(sessionID)) return Effect.void;
    checking.add(sessionID);
    return effect.pipe(Effect.ensuring(Effect.sync(() => checking.delete(sessionID))));
  });

const dismissed = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Cause.isDieReason(reason) && Predicate.isTagged(reason.defect, "QuestionTool.CancelledError"),
  );

const LIMIT = 2;
const RECOMMENDED = "recommended";

const named = (value: unknown) =>
  typeof value === "object" && value !== null && "name" in value ? value.name : undefined;

const inputID = (value: unknown) =>
  typeof value === "object" && value !== null && "id" in value ? value.id : undefined;

const recommendedPart = (part: SessionMessage.AssistantContent) => {
  if (part.type !== "tool" || part.state.status !== "completed") return false;
  if (part.name === "skill") {
    return (
      part.state.metadata?.name === RECOMMENDED ||
      inputID(part.state.input) === RECOMMENDED ||
      named(part.native?.metadata) === RECOMMENDED
    );
  }
  if (part.name === "mcp_opencode_skill") {
    return named(part.native?.metadata) === RECOMMENDED || part.state.metadata?.name === RECOMMENDED;
  }
  return false;
};

const hasRecommended = (messages: readonly SessionMessage.Info[]) =>
  messages.some((message) => {
    if (message.type === "skill") return message.name === RECOMMENDED || message.skill === RECOMMENDED;
    if (message.type === "user") {
      return (message.skills ?? []).some((skill) => skill.name === RECOMMENDED || skill.id === RECOMMENDED);
    }
    return message.type === "assistant" && message.content.some(recommendedPart);
  });

const missing = Schema.is(Schema.Struct({ _tag: Schema.Literals(["Session.NotFoundError", "SessionNotFoundError"]) }));

const settledNotice = Schema.is(
  Schema.Struct({
    _tag: Schema.Literals([
      "Session.NotFoundError",
      "SessionNotFoundError",
      "Session.ClosedError",
      "Session.SyntheticConflictError",
      "ConflictError",
    ]),
  }),
);

function hostFor(ctx: Plugin.Context, run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>): Host {
  return {
    storage: {
      get: (key) => run(ctx.storage.get(key)),
      set: async (key, value) => {
        const save = () => run(ctx.storage.set(key, value));
        if (!Schema.is(Question)(value)) return save();
        if (value.state === "open") return openCard(value.asker, save);
        await save();
        if (!waiting(value)) reconsider(value.asker);
      },
      remove: (key) => run(ctx.storage.remove(key)),
      scan: (options) => run(ctx.storage.scan(options)),
    },
    get: (sessionID) => run(ctx.session.get({ sessionID }).pipe(Effect.catchIf(missing, () => Effect.succeed(null)))),
    synthetic: (input) =>
      run(
        ctx.session.synthetic(input).pipe(
          Effect.asVoid,
          Effect.catchIf(settledNotice, () => Effect.void),
        ),
      ),
    workflow: (sessionID) =>
      run(
        Effect.suspend(() => ctx.rpc(workflow).state({ sessionID })).pipe(
          Effect.map((state) => state?.flow ?? null),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(undefined))),
        ),
      ),
    unpark: (input) =>
      run(
        Effect.suspend(() => ctx.rpc(sessions).unpark(input)).pipe(
          Effect.map(({ held }) => (held ? ("held" as const) : ("released" as const))),
          Effect.catchIf(refusal, () => Effect.succeed("refused" as const)),
        ),
      ),
  };
}

const waiting = (question: Question) =>
  question.state === "open" ||
  releasing(question) ||
  question.notices.some((notice) => notice.to === question.asker && !notice.delivered);

const progress = (ctx: Plugin.Context, flow?: Flow) =>
  Effect.gen(function* () {
    const lanes: Record<string, Lane> = {};
    if (!flow) return lanes;
    for (const [sessionID, n] of Object.entries(flow.links)) {
      if (flow.marks[n]) continue;
      const child = yield* ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(Effect.option);
      if (Option.isNone(child)) continue;
      const { time, outcome } = child.value;
      const state = fact({
        time: {
          busy: time.busy && DateTime.toEpochMillis(time.busy),
          idle: time.idle && DateTime.toEpochMillis(time.idle),
        },
        outcome,
      });
      if (state) lanes[sessionID] = state.lane;
    }
    return lanes;
  });

const check = (
  ctx: Plugin.Context,
  core: Service,
  file: string,
  idle: { readonly session: Session.Info; readonly background: Turn["background"] },
) =>
  Effect.gen(function* () {
    const { session, background } = idle;
    if (exempt(session) || deciding(file, session.id)) return;
    const sessionID = session.id;
    const goal = yield* ctx.rpc(Goal.Definition).get({ sessionID });
    if (
      goal &&
      (goal.status === "active" || !session.time.busy || goal.updatedAt >= DateTime.toEpochMillis(session.time.busy))
    )
      return;
    const messages = yield* ctx.session.context({ sessionID }).pipe(Effect.orDie);
    const ledger = yield* Effect.tryPromise(() => core.openFor(sessionID));
    const state = yield* Effect.suspend(() => ctx.rpc(workflow).state({ sessionID })).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("question: workflow state failed", cause).pipe(Effect.as(undefined)),
      ),
    );
    const lanes = yield* progress(ctx, state?.flow);
    const standby =
      standsBy(recover(session)) &&
      state !== undefined &&
      !state.flow &&
      (!goal || goal.status === "complete") &&
      (yield* Effect.suspend(() => ctx.rpc(drive).state({ sessionID })).pipe(
        Effect.map((status) => status.root === sessionID && status.on),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("question: Drive unavailable; no standby", cause).pipe(Effect.as(false)),
        ),
      ));
    const hold = frozen(file, session);
    const verdict = review({
      sessionID,
      session,
      messages,
      background,
      flow: state?.flow,
      hold,
      lanes,
      standby,
      ledger,
    });
    if (verdict.action === "skip") return;
    const { messageID } = verdict;
    if (verdict.action === "warn")
      return yield* Effect.logWarning("question: Idle failure after handoff check", { sessionID, messageID });
    yield* remind(ctx, file, {
      sessionID,
      text: [
        verdict.ready && `Ready unstarted steps: ${verdict.ready.join(", ")}.`,
        verdict.returned && `Returned results to check: ${verdict.returned.join(", ")}.`,
        verdict.steps && `Ready \`you\` steps: ${verdict.steps.join(", ")}.`,
        instructions(hold),
      ]
        .filter(Boolean)
        .join("\n"),
      description: "Ask check",
      metadata: { ...marker, messageID },
      resume: false,
    });
  });

const asToolError = (error: unknown) =>
  new Tool.Error({ message: error instanceof Error ? error.message : String(error) });

const direct = (ask: Execute, input: Queued["input"], context: Tool.Context) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => protect(context.sessionID), catch: asToolError }),
    () => ask(input, context),
    (release) => Effect.sync(release),
  ).pipe(Effect.map(({ content, metadata }) => ({ content, metadata })));

const noop = async (_question: Question) => {};

function subscribe(
  ctx: Plugin.Context,
  core: Service,
  queued: Map<string, Queued>,
  fail: (what: string, error: unknown) => void,
) {
  return ctx.event.subscribe({ types: [...watched] }).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        const { sessionID } = event.data;
        const entry = queued.get(sessionID);
        if (event.type === "session.inbox.enqueued") {
          if (entry?.chat && event.data.item?.type === "user" && follows(event, entry.sequence))
            Deferred.doneUnsafe(entry.chat, Effect.void);
          return;
        }
        if (
          entry &&
          !entry.chat &&
          (event.type.startsWith("session.execution.") || event.type === "session.deleted") &&
          follows(event, entry.sequence)
        ) {
          queued.delete(sessionID);
          entry.release();
        }
        if (!claim(`event/${event.id}`)) return;
        const handle = () => {
          if (event.type === "session.deleted") return core.forget(sessionID);
          if (event.type === "session.archived" || event.type === "session.renamed") return core.touched(sessionID);
          if (event.type === "session.metadata.updated")
            return event.data.metadata.closed !== undefined ? core.touched(sessionID) : Promise.resolve();
          return core.execution(sessionID, event.type === "session.execution.started");
        };
        void handle().catch((error: unknown) => fail(event.type, error));
      }),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("question: event stream failed", cause),
    ),
    Effect.forkScoped,
  );
}

export default Plugin.define({
  id: "question",
  effect: (ctx) =>
    Effect.gen(function* () {
      const file = store.located(ctx.app.channel);
      const scope = yield* Scope.Scope;
      const fiber = Fiber.getCurrent();
      if (!fiber) return yield* Effect.die(new Error("question: setup started outside a fiber"));
      const run = Effect.runPromiseWith(fiber.context);
      const fork = Effect.runForkWith(fiber.context);
      const fail = (what: string, error: unknown) =>
        fork(
          Effect.logError(`question: ${what} failed`, {
            error: error instanceof Error ? error.message : String(error),
          }),
        );

      yield* handoff(ctx);

      let emit = noop;
      const core = service(hostFor(ctx, run), file, (question) => emit(question), fail);
      yield* Effect.addFinalizer(() => Effect.sync(core.stop));
      const detach = observe(file, async (id) =>
        (await core.book.all()).some((question) => question.asker === id && waiting(question)),
      );
      yield* Effect.addFinalizer(() => Effect.sync(detach));
      const detachTree = observe(
        file,
        async (id) => (await core.book.all()).some((question) => question.root === id && waiting(question)),
        "tree",
      );
      yield* Effect.addFinalizer(() => Effect.sync(detachTree));
      const rpc = yield* ctx.rpc
        .register(api, { typed: () => Effect.succeed({}), ...rpcHandlers(core) })
        .pipe(Effect.orDie);
      emit = (question) =>
        run(rpc.events.emit("changed", { id: question.id, root: question.root }).pipe(Effect.asVoid));

      const queued = new Map<string, Queued>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const entry of queued.values()) entry.release();
          queued.clear();
        }),
      );

      const queue = (ask: Execute, input: Queued["input"], context: Tool.Context) =>
        Effect.try({
          try: () => {
            const { sessionID } = context;
            if (queued.has(sessionID)) throw new Error(TWICE);
            queued.set(sessionID, { ask, input, context, ...atCall(file, context), release: protect(sessionID) });
            return { content: QUEUED };
          },
          catch: asToolError,
        });

      const open = ({ ask, input, context, messageSeq }: Queued) =>
        Effect.gen(function* () {
          const { sessionID, messageID, id: callID } = context;
          if (!store.opened(file, (db) => db.query(pending).get(sessionID, messageID, messageSeq, callID))) return;
          const count = input.questions.length;
          const note = (state: State, text: string, answers?: readonly (readonly string[])[]) => ({
            sessionID,
            text,
            description: `${verbs[state]} ${count} ${count === 1 ? "question" : "questions"}`,
            metadata: { source: "question", messageID, callID, state, ...(answers && { answers }) },
          });
          const exit = yield* Effect.exit(ask(input, context));
          if (Exit.isSuccess(exit)) {
            const { content, metadata } = exit.value;
            const answers = Schema.is(Answered)(metadata) ? metadata.answers : [];
            yield* ctx.session.synthetic(
              note("answered", typeof content === "string" ? content : JSON.stringify(content), answers),
            );
            return;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
          if (dismissed(exit.cause)) {
            yield* Effect.acquireUseRelease(
              Effect.sync(() => protect(sessionID)),
              () =>
                ctx.session
                  .wait({ sessionID })
                  .pipe(Effect.andThen(ctx.session.synthetic({ ...note("dismissed", DISMISSED), resume: false }))),
              (release) => Effect.sync(release),
            ).pipe(
              Effect.tapCause((cause) => Effect.logError("question: dismissal note failed", cause)),
              Effect.ignore,
              Effect.forkIn(scope, { startImmediately: true }),
            );
            return;
          }
          const error = Cause.findErrorOption(exit.cause);
          if (Option.isNone(error)) return yield* Effect.failCause(exit.cause);
          const { message } = error.value;
          yield* ctx.session.synthetic(note("failed", message));
        });

      yield* ctx.tool.hook("execute.before", (event) =>
        Effect.sync(() => {
          if (event.tool === "question") asked.add(event.id);
        }),
      );

      const questions = questionsTool(core, (call, reason) => {
        const sessionID = Session.ID.make(call.sessionID);
        return writeMark(
          file,
          sessionID,
          {
            get: () => run(ctx.session.get({ sessionID })),
            update: (metadata) => run(ctx.session.update({ sessionID, metadata })),
          },
          { messageID: call.messageID, reason },
        );
      });
      const read = listing(core);

      yield* ctx.tool.transform((editor) => {
        // Keep this on the Effect API: the promise API drops form.created's location, hiding the popup.
        editor.update("question", (tool) => {
          const ask = tool.execute;
          tool.description = `${tool.description}\n${usage}`;
          delete tool.output;
          tool.execute = (input, context) =>
            Effect.gen(function* () {
              const queuedCall = asked.delete(context.id);
              const count = Array.isArray(input?.questions) ? input.questions.length : 0;
              if (count > LIMIT) {
                const messages = yield* ctx.session.context({ sessionID: context.sessionID }).pipe(Effect.orDie);
                if (!hasRecommended(messages)) {
                  return yield* new Tool.Error({
                    message: `Ask at most ${LIMIT} questions per turn (got ${count}). Load the \`recommended\` skill first before bundling more.`,
                  });
                }
              }
              return yield* queuedCall ? queue(ask, input, context) : direct(ask, input, context);
            });
        });
        editor.add({
          name: questions.name,
          description: questions.description,
          input: questions.input,
          options: questions.options,
          execute: (input, context) =>
            Effect.tryPromise({
              try: () => questions.run(input, context).then((content) => ({ content })),
              catch: asToolError,
            }),
        });
        editor.add({
          name: "question_list",
          description: listDescription,
          input: ListInput,
          output: ListOutput,
          options: { namespace: "opencode", codemode: true, pinned: true },
          execute: (input, context) =>
            Effect.tryPromise({
              try: async () => {
                const output = await read(input, context.sessionID);
                return { output, content: JSON.stringify(output, null, 2) };
              },
              catch: asToolError,
            }),
        });
      });

      const hooks = ctx.session as Plugin.Context["session"] & {
        hook(name: "experimental.step", callback: (event: Step) => Effect.Effect<void>): Effect.Effect<unknown>;
      };
      yield* hooks.hook("experimental.step", (event) =>
        restate(ctx, file, core, event).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("question: step hook failed", cause),
          ),
        ),
      );
      yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) =>
        alone(
          sessionID,
          Effect.gen(function* () {
            const entry = queued.get(sessionID);
            if (entry?.chat) return;
            if (entry) {
              entry.chat = Deferred.makeUnsafe();
              const form = yield* open(entry).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    queued.delete(sessionID);
                    entry.release();
                  }),
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("question: form failed", cause),
                ),
                Effect.forkIn(scope, { startImmediately: true }),
              );
              return yield* Effect.raceFirst(Fiber.join(form), Deferred.await(entry.chat)).pipe(
                Effect.onInterrupt(() => Fiber.interrupt(form)),
              );
            }
            const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie);
            yield* check(ctx, core, file, { session, background });
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("question: idle hook failed", cause),
          ),
        ),
      );

      yield* subscribe(ctx, core, queued, fail);

      const runSweep = () => {
        if (claim(`sweep/${Math.floor(Date.now() / SWEEP)}`))
          void core.sweep().catch((error: unknown) => fail("sweep", error));
      };
      runSweep();
      const timer = setInterval(runSweep, SWEEP);
      timer.unref();
      yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)));
    }),
});
