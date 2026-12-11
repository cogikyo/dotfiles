import { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Effect, Exit, Option, Predicate, Schema, Scope } from "effect";
import * as store from "../mail/store.ts";
import { asked } from "./asked.ts";
import { marker, review } from "./check.ts";
import { api } from "./rpc.ts";

const WITHDRAWN =
  "Popup withdrawn for waiting mail; the user did not answer it and nothing ran. Read the mail first: if it relays the user's decision here, act on it without asking again; otherwise do what the mail needs, then call this tool again if you still need the user.";

const QUEUED =
  "Queued. Now write your full reply as this turn's final text and end the turn; the form opens under it, and the answers arrive as the next message.";

const TWICE = "A form is already queued for this turn; ask every question in one call.";

const DISMISSED =
  "The user closed the form without answering; no answer was recorded, and none is promised in chat. Do not re-ask on this alone. If they return to the decision or later work still waits on it, ask or decide as usual, unless they declined, deferred, or chose to answer in chat. A dismissed live-check verdict still waits for their chat reply.";

const CHECK = [
  "Ask check: your last reply may leave an answer or approval waiting on the user in chat text, where the session looks idle. Before the turn ends:",
  "- If nothing waits on the user, a handoff is underway, a review of finished work waits on a ready `you` step in the stored workflow (approvals and live checks still use `question`), or they answered, declined, deferred, or chose chat, continue or end without repeating the ask. A dismissed live-check verdict counts as choosing chat.",
  "- Otherwise, if the decision meets a `verify/decide` trigger and a packet would help, launch the decider; your drive line and approval limits still apply.",
  "- Otherwise, call `question`, or `terminal` for a step that needs their keyboard.",
  "Handle any other input that arrived with this note first. This note approves nothing and comes once per turn.",
].join("\n");

const inbox = "SELECT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1) AS pending";

const usage = [
  "- The call returns at once and queues the form. After it, write your full reply as this turn's final text and end the turn; the form opens under your reply, and the answers arrive as the next message",
  "- Ask every question in one call",
].join("\n");

const Answered = Schema.Struct({ answers: Schema.Array(Schema.Array(Schema.String)) });

type Execute = Tool.Info["execute"];
type Queued = {
  readonly ask: Execute;
  readonly input: { readonly questions: readonly unknown[] };
  readonly context: Tool.Context;
  readonly at: number;
};
type State = "answered" | "dismissed" | "withdrawn" | "failed";

const verbs: Record<State, string> = {
  answered: "Answered",
  dismissed: "Dismissed",
  withdrawn: "Withdrew",
  failed: "Dropped",
};

const due = (file: string, sessionID: string) =>
  Effect.try(() => store.due(sessionID, file)).pipe(
    Effect.catchCause((cause) => Effect.logError("question: withdraw check failed", cause).pipe(Effect.as(false))),
  );

declare global {
  var questionTyped: Map<string, number> | undefined;
  var questionChecking: Set<string> | undefined;
}

// Share the map across hot reloads so waiting forms see typing reports from new handlers.
globalThis.questionTyped ??= new Map();
const typed = globalThis.questionTyped;
globalThis.questionChecking ??= new Set();
const checking = globalThis.questionChecking;

const held = (sessionID: string) => Date.now() - (typed.get(sessionID) ?? 0) < store.patience.normal;

const report = ({ sessionID }: { readonly sessionID: string }) =>
  Effect.sync(() => {
    if (typed.has(sessionID)) typed.set(sessionID, Date.now());
    return {};
  });

const pending = (file: string, sessionID: string) =>
  Effect.try(
    () => store.opened(file, (db) => db.query<{ pending: number }, [string]>(inbox).get(sessionID)?.pending) !== 0,
  ).pipe(Effect.catchCause((cause) => Effect.logError("question: inbox check failed", cause).pipe(Effect.as(true))));

const alone = <E>(sessionID: string, effect: Effect.Effect<void, E>) =>
  Effect.suspend(() => {
    if (checking.has(sessionID)) return Effect.void;
    checking.add(sessionID);
    return effect.pipe(Effect.ensuring(Effect.sync(() => checking.delete(sessionID))));
  });

const withdraw = (file: string, sessionID: string) =>
  Effect.gen(function* () {
    typed.set(sessionID, 0);
    while (held(sessionID) || !(yield* due(file, sessionID))) yield* Effect.sleep(store.poll);
    return yield* new Tool.Error({ message: WITHDRAWN });
  }).pipe(Effect.ensuring(Effect.sync(() => typed.delete(sessionID))));

const current = (entry: Queued, time: { readonly busy?: DateTime.Utc }) =>
  time.busy !== undefined && DateTime.toEpochMillis(time.busy) <= entry.at;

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

const queued = new Map<string, Queued>();

export default Plugin.define({
  id: "question",
  effect: (ctx) =>
    Effect.gen(function* () {
      const file = store.located(ctx.app.channel);
      const scope = yield* Scope.Scope;

      yield* ctx.rpc.register(api, { typed: report }).pipe(Effect.orDie);

      const queue = (ask: Execute, input: Queued["input"], context: Tool.Context) =>
        Effect.gen(function* () {
          const { time } = yield* ctx.session.get({ sessionID: context.sessionID }).pipe(Effect.orDie);
          const known = queued.get(context.sessionID);
          if (known && current(known, time)) return yield* new Tool.Error({ message: TWICE });
          queued.set(context.sessionID, { ask, input, context, at: Date.now() });
          return { content: QUEUED };
        });

      const open = ({ ask, input, context }: Queued) =>
        Effect.gen(function* () {
          const { sessionID, messageID, id: callID } = context;
          const count = input.questions.length;
          const note = (state: State, text: string, answers?: readonly (readonly string[])[]) => ({
            sessionID,
            text,
            description: `${verbs[state]} ${count} ${count === 1 ? "question" : "questions"}`,
            metadata: { source: "question", messageID, callID, state, ...(answers && { answers }) },
          });
          const exit = yield* Effect.exit(Effect.raceFirst(ask(input, context), withdraw(file, sessionID)));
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
            yield* ctx.session.wait({ sessionID }).pipe(
              Effect.andThen(ctx.session.synthetic({ ...note("dismissed", DISMISSED), resume: false })),
              Effect.tapCause((cause) => Effect.logError("question: dismissal note failed", cause)),
              Effect.ignore,
              Effect.forkIn(scope),
            );
            return;
          }
          const error = Cause.findErrorOption(exit.cause);
          if (Option.isNone(error)) return yield* Effect.failCause(exit.cause);
          const { message } = error.value;
          yield* ctx.session.synthetic(note(message === WITHDRAWN ? "withdrawn" : "failed", message));
        });

      yield* ctx.tool.hook("execute.before", (event) =>
        Effect.sync(() => {
          if (event.tool === "question") asked.add(event.id);
        }),
      );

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
              return yield* queuedCall
                ? queue(ask, input, context)
                : Effect.raceFirst(ask(input, context), withdraw(file, context.sessionID)).pipe(
                    Effect.map(({ content, metadata }) => ({ content, metadata })),
                  );
            });
        });
      });

      const nudge = (sessionID: Session.ID, messageID: string) =>
        alone(
          sessionID,
          Effect.gen(function* () {
            if (yield* pending(file, sessionID)) return;
            yield* ctx.session.synthetic({
              sessionID,
              text: CHECK,
              description: "Ask check",
              metadata: { ...marker, messageID },
              resume: false,
            });
          }),
        );

      yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) =>
        Effect.gen(function* () {
          const entry = queued.get(sessionID);
          queued.delete(sessionID);
          const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie);
          if (entry && current(entry, session.time)) return yield* open(entry);
          const messages = yield* ctx.session.context({ sessionID }).pipe(Effect.orDie);
          const verdict = review({ sessionID, session, messages, background });
          if (verdict.action === "warn")
            return yield* Effect.logWarning("question: text ask left after its check", {
              sessionID,
              messageID: verdict.messageID,
            });
          if (verdict.action === "nudge") yield* nudge(sessionID, verdict.messageID);
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("question: idle hook failed", cause),
          ),
        ),
      );
    }),
});
