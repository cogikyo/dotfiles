import { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Cause, Deferred, Effect, Fiber, Option, Schema, Scope, Stream } from "effect";
import { statSync } from "node:fs";
import { clean, label, tail } from "../terminal/server.ts";
import { offer, seat, settle, type Choice, type Offer } from "./prompt.ts";
import { Stored } from "./record.ts";

const turnkey = "/usr/local/bin/turnkey";
const socket = "/run/turnkey/sock";

const Input = Schema.Struct({
  argv: Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
    description:
      "Command and arguments; argv[0] without a slash resolves in /usr/local/sbin, /usr/local/bin, /usr/bin.",
  }),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
    description: "One line shown in the prompt and on the phone: what the command does and why.",
  }),
});

const description = [
  "Ask the user to approve one non-interactive root command, at the desk with sudo or with a passkey on their phone; use it for every command that needs root but not the user's keyboard.",
  "The command runs with cwd `/`, no stdin or tty, and a clean environment, so pass absolute paths and leave out `sudo`.",
  "Use `terminal` instead for interactive commands, password prompts, and `dctl` root stages.",
  "Only top-level sessions can call it; a child session returns the command to its parent as a blocker.",
  "Get any approval the user or repository requires first, such as ask-first root stages; then call it without a Ready popup, since the call itself offers Run it, Run manually, and Deny.",
  "Never hand the user the command to run with sudo themselves; Run manually shows them a line that approves only this request.",
  "An identical retry attaches to the same pending request.",
  "Never call it in a loop: repeated denials start a cooldown.",
  "The call blocks until the user answers (up to 15 minutes) and the command ends, then returns the outcome, a journal pointer, and an output tail.",
].join(" ");

const Event = Schema.Union([
  Schema.Struct({ event: Schema.Literal("pending"), id: Schema.String, record: Schema.String }),
  Schema.Struct({ event: Schema.Literal("running"), id: Schema.String, unit: Schema.String }),
  Schema.Struct({
    event: Schema.Literal("done"),
    id: Schema.String,
    unit: Schema.String,
    result: Schema.String,
    code: Schema.String,
    status: Schema.Int,
  }),
  Schema.Struct({
    event: Schema.Literal("output"),
    text: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ event: Schema.Literals(["denied", "expired", "failed"]), id: Schema.String }),
  Schema.Struct({
    event: Schema.Literal("error"),
    id: Schema.optionalKey(Schema.String),
    error: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  }),
]);
const Line = Schema.fromJsonString(Event);
const normal = new Set(["success", "exit-code", "signal", "core-dump"]);
const answers = { denied: "denied", expired: "expired after 15 min", failed: "failed: three bad assertions" } as const;
const advice: Readonly<Record<string, string>> = {
  invalid: "fix argv or reason to meet the daemon's field rules",
  malformed: "the daemon could not decode the request; report it instead of retrying",
  "wait-failed": "the daemon lost track of the run; check the journal before retrying",
  "start-failed": "approved, but the unit did not start; report it instead of retrying",
  "limit-pending": "too many pending requests, or clients on this one; wait for one to end",
  "limit-rate": "too many requests this hour; wait before asking again",
  cooldown: "recent denials started a cooldown; wait it out and ask the user before retrying",
  "not-found": "argv[0] is not an executable; pass an absolute path",
  unreachable: "the client never reached the daemon, so nothing was submitted; tell the user turnkey is unreachable",
};
const lost = new Set(["stopping", "disconnected", "interrupted"]);
const final = new Set(["running", "done", "denied", "expired", "failed", "start-failed", "wait-failed"]);
const Recorded = Schema.fromJsonString(Stored);
const Id = /^[0-9a-f]{32}$/u;

type Event = typeof Event.Type;
type Outcome = Exclude<Event["event"], "pending" | "running" | "output">;
type State = {
  id?: string;
  unit?: string;
  outcome?: Outcome;
  summary?: string;
  exit?: number;
  output?: { text?: string; error?: string };
  failure?: string;
  choice?: Choice;
};
type Prompt = Omit<Offer, "id" | "stored">;

function unsafe(input: { argv: readonly string[]; reason: string }) {
  const fields = [...input.argv.map((value, index) => [`argv[${index}]`, value] as const), ["reason", input.reason]];
  for (const [field, value] of fields) {
    const char = value.match(/\p{Cc}/u)?.[0];
    if (char === undefined) continue;
    const code = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `${field} contains control character U+${code}; none are allowed.`;
  }
}

type Asking = {
  readonly start: (id: string, stored: Stored) => Effect.Effect<void, never, Scope.Scope>;
  readonly stop: Effect.Effect<void>;
};
type Call = { readonly argv: readonly string[]; readonly context: Tool.Context; readonly asking: Asking };
type Pending = Extract<Event, { event: "pending" }>;

function misrouted(state: State, event: Event) {
  const id = "id" in event ? event.id : undefined;
  if (id === undefined) return;
  if (!Id.test(id)) return `turnkey sent a malformed id: ${id}`;
  if (state.id !== undefined && id !== state.id) return `turnkey switched from request ${state.id} to ${id}`;
}

function pending(state: State, event: Pending, { argv, context, asking }: Call) {
  return Effect.gen(function* () {
    const stored = Schema.decodeUnknownOption(Recorded)(Buffer.from(event.record, "base64url").toString("utf8"));
    if (Option.isNone(stored)) {
      return yield* new Tool.Error({ message: `turnkey sent a record approve cannot read: ${event.record}` });
    }
    const shown = stored.value;
    if (shown.id !== event.id || shown.argv.length !== argv.length || shown.argv.some((arg, i) => arg !== argv[i])) {
      return yield* new Tool.Error({ message: `turnkey sent a record for another request: ${event.record}` });
    }
    if (state.id !== undefined) return;
    state.id = event.id;
    yield* asking.start(event.id, shown);
    const { exe, flags, expires } = shown;
    return yield* context.progress({ phase: "pending", id: event.id, argv: shown.argv, exe, flags, expires });
  });
}

function conclude(event: Exclude<Event, Pending>) {
  if (!("id" in event) || event.id === undefined) return;
  if (final.has(event.event === "error" ? event.error : event.event)) settle(event.id);
}

function step(state: State, line: string, call: Call) {
  return Effect.gen(function* () {
    const event = Option.getOrUndefined(Schema.decodeUnknownOption(Line)(line));
    if (!event) return;
    const wrong = misrouted(state, event);
    if (wrong) return yield* new Tool.Error({ message: wrong });
    if (event.event === "pending") return yield* pending(state, event, call);
    yield* call.asking.stop;
    conclude(event);
    switch (event.event) {
      case "running":
        state.id = event.id;
        state.unit = event.unit;
        return yield* call.context.progress({ phase: "running", id: event.id, unit: event.unit });
      case "done": {
        const signal = event.code === "exited" ? `exit ${event.status}` : `${event.code} by signal ${event.status}`;
        const result = normal.has(event.result) ? "" : ` (${event.result})`;
        Object.assign(state, { id: event.id, unit: event.unit, outcome: "done" });
        state.summary = `approved and ran: ${signal}${result}`;
        if (event.code === "exited") state.exit = event.status;
        return;
      }
      case "output":
        state.output = event;
        return;
      case "denied":
      case "expired":
      case "failed":
        Object.assign(state, { id: event.id, outcome: event.event, summary: answers[event.event] });
        return;
      case "error": {
        if (event.id !== undefined) state.id = event.id;
        const detail = event.detail?.replace(/\s+/gu, " ").trim();
        const hint = lost.has(event.error) ? unknown(state) : advice[event.error];
        state.outcome = "error";
        state.failure = event.error;
        state.summary = `turnkey error: ${event.error}${detail ? ` ${detail}` : ""}${hint ? `; ${hint}` : ""}`;
        return;
      }
    }
  });
}

function unknown(state: State) {
  const unit = state.unit ?? (state.id && `turnkey-${state.id}.service`);
  if (!unit) {
    return "the outcome is unknown; run `turnkey status` and `systemctl list-units 'turnkey-*'` before asking again";
  }
  return `the outcome is unknown and the command may have run as ${unit}; check systemctl status ${unit} or journalctl -u ${unit} before asking again`;
}

function abandoned(choice: Choice, id: string) {
  const closed = [
    `This call stopped waiting and closed its turnkey client for request ${id}.`,
    "Whether the command runs is unknown: another client still waiting on the request, or an approval that landed first, can run it.",
    "Do not run this command another way, and do not call `approve` again for it unless the user asks.",
  ].join(" ");
  if (choice.kind === "dismissed") {
    return `The approval form closed without an answer, by Esc, a non-interactive client such as \`opencode run\`, or a reload. ${closed}`;
  }
  return [
    `The user typed an answer instead of choosing an option: "${choice.text}".`,
    "Treat it as feedback, not as approval.",
    closed,
    "If the answer asks something or voices doubt, answer it; otherwise act on it within those limits.",
  ].join(" ");
}

function report(state: State, code: number, stderr: string) {
  if (!state.summary) {
    const detail = stderr.trim().slice(-2000);
    const message = state.unit
      ? `turnkey exited ${code} while ${state.unit} was running; see journalctl -u ${state.unit}`
      : `turnkey exited ${code} without a result${detail ? `: ${detail}` : ""}`;
    return Effect.fail(new Tool.Error({ message }));
  }
  const lines = [state.summary, ...(state.unit ? [`Log: journalctl -u ${state.unit}`] : [])];
  if (state.output?.error !== undefined) lines.push("", `Output unavailable: ${state.output.error}`);
  else if (state.output !== undefined) {
    const output = tail(clean(state.output.text ?? ""), false);
    lines.push("", ...(output.text ? [output.cut ? "Output (end only):" : "Output:", output.text] : ["No output."]));
  }
  const { id, unit, outcome, exit } = state;
  const metadata = Object.fromEntries(
    Object.entries({ id, unit, outcome, exit }).filter(([, value]) => value !== undefined),
  );
  return Effect.succeed({ content: lines.join("\n"), metadata });
}

function run(bin: string, input: typeof Input.Type, context: Tool.Context, prompt: Prompt | undefined) {
  return Effect.gen(function* () {
    const command = [
      bin,
      "run",
      "--json",
      "--session",
      context.sessionID,
      "--reason",
      input.reason,
      "--",
      ...input.argv,
    ];
    const proc = yield* Effect.acquireRelease(
      Effect.try({
        try: () => Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
        catch: (error) => new Tool.Error({ message: `turnkey failed to start: ${String(error)}` }),
      }),
      (child) => Effect.sync(() => child.kill()),
    );
    const state: State = {};
    const broken = yield* Deferred.make<never, Tool.Error>();
    let fiber: Fiber.Fiber<unknown> | undefined;
    const asking: Asking = {
      start: (id, stored) =>
        Effect.gen(function* () {
          if (!prompt) return;
          const place = yield* Effect.acquireRelease(
            Effect.sync(() => seat(id)),
            (taken) => Effect.sync(() => taken?.leave()),
          );
          if (!place) return;
          fiber = yield* offer({ ...prompt, id, stored }, place).pipe(
            Effect.flatMap((choice) =>
              Effect.sync(() => {
                if (!choice) return;
                state.choice = choice;
                proc.kill();
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Deferred.failCause(broken, cause),
            ),
            Effect.forkScoped,
          );
        }),
      stop: Effect.suspend(() => (fiber ? Fiber.interrupt(fiber) : Effect.void)),
    };
    const events = Stream.fromReadableStream({
      evaluate: () => proc.stdout,
      onError: (error) => new Tool.Error({ message: `reading turnkey output failed: ${String(error)}` }),
    }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => step(state, line, { argv: input.argv, context, asking })),
    );
    const [, stderr, code] = yield* Effect.raceFirst(
      Effect.all([events, Effect.promise(() => new Response(proc.stderr).text()), Effect.promise(() => proc.exited)], {
        concurrency: "unbounded",
      }),
      Deferred.await(broken),
    );
    const { id, unit, outcome, choice } = state;
    if (choice && id && !unit && (outcome === undefined || state.failure === "interrupted")) {
      return { content: abandoned(choice, id), metadata: { id, outcome: "abandoned", choice: choice.kind } };
    }
    return yield* report(state, code, stderr);
  }).pipe(Effect.scoped);
}

export function create(bin: string, sock = socket) {
  return Plugin.define({
    id: "approve",
    effect: (ctx) =>
      ctx.tool.transform((editor) => {
        editor.add({
          name: "approve",
          description,
          input: Input,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const invalid = unsafe(input);
              if (invalid) return yield* new Tool.Error({ message: invalid });
              const session = yield* ctx.session.get({ sessionID: context.sessionID }).pipe(Effect.orDie);
              if (session.parentID) {
                return yield* new Tool.Error({
                  message: "approve is for top-level sessions only; return the command to your parent as a blocker",
                });
              }
              if (!statSync(bin, { throwIfNoEntry: false })?.isFile()) {
                return yield* new Tool.Error({
                  message: `turnkey is not installed at ${bin}; tell the user`,
                });
              }
              yield* ctx.permission.assert({
                sessionID: context.sessionID,
                agent: context.agent,
                action: "approve",
                resources: [input.argv.join(" ")],
                source: { type: "tool", messageID: context.messageID, id: context.id },
              });
              const forms = (ctx.session as { form?: Offer["forms"] }).form;
              const prompt = forms && {
                forms,
                sessionID: context.sessionID,
                tool: { messageID: context.messageID, id: context.id },
                session: label(session.title),
                socket: sock,
                permit: (line: string) =>
                  ctx.permission.assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    action: "terminal",
                    resources: [line],
                    source: { type: "tool", messageID: context.messageID, id: context.id },
                  }),
              };
              return yield* run(bin, input, context, prompt);
            }),
        });
      }),
  });
}

export default create(turnkey);
