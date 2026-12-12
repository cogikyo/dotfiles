import type { SessionApi } from "@opencode/client/effect/api";
import type { Tool } from "@opencode/schema/tool";
import { Effect, Option, Predicate, Schema } from "effect";
import { connect } from "node:net";
import { desktop, window } from "../terminal/server.ts";
import { approver, command, explain, type Stored } from "./record.ts";

type Forms = SessionApi<unknown>["form"];

export type Offer = {
  readonly forms: Forms;
  readonly sessionID: string;
  readonly tool: { readonly messageID: string; readonly id: string };
  readonly id: string;
  readonly stored: Stored;
  readonly session: string;
  readonly socket: string;
  readonly permit: (command: string) => Effect.Effect<void, Tool.Error>;
};

export type Choice = { readonly kind: "dismissed" } | { readonly kind: "typed"; readonly text: string };
type Answer = Choice | { readonly kind: "run" } | { readonly kind: "manual" } | { readonly kind: "deny" };
type View = { readonly run: boolean; readonly manual: "offer" | "shown" | "hidden" };

type Request = {
  done: boolean;
  until: number;
  queue: Array<() => void>;
  readonly settled: PromiseWithResolvers<void>;
};

export type Seat = { readonly turn: Promise<void>; readonly settled: Promise<void>; readonly leave: () => void };

const key = "choice";
const picks = ["run", "manual", "deny"] as const;
const poll = "500 millis";
const linger = 15 * 60 * 1000;
const cap = 64;
const Reply = Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) }));

declare global {
  var approveRequests: Map<string, Request> | undefined;
}

globalThis.approveRequests ??= new Map();
const requests = globalThis.approveRequests;

function prune(now: number) {
  for (const [id, request] of requests) {
    if (request.queue.length === 0 && (request.until <= now || requests.size > cap)) requests.delete(id);
  }
}

function open(id: string) {
  const now = Date.now();
  prune(now);
  const found = requests.get(id);
  if (found) return found;
  const request: Request = { done: false, until: now + linger, queue: [], settled: Promise.withResolvers() };
  requests.set(id, request);
  return request;
}

export function settle(id: string) {
  const request = open(id);
  request.done = true;
  request.until = Date.now() + linger;
  request.settled.resolve();
}

export function seat(id: string): Seat | undefined {
  const request = open(id);
  if (request.done) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  request.queue.push(resolve);
  if (request.queue.length === 1) resolve();
  const leave = () => {
    const head = request.queue[0] === resolve;
    request.queue = request.queue.filter((item) => item !== resolve);
    if (request.done) return;
    if (request.queue.length === 0) return void (requests.get(id) === request && requests.delete(id));
    if (head) request.queue[0]();
  };
  return { turn: promise, settled: request.settled.promise, leave };
}

const clean = (text: string) => text.replace(/\p{Cc}+/gu, " ").trim();

function clock(seconds: number) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function body(input: Offer, view: View) {
  const { stored } = input;
  const until = clock(stored.expires);
  const where =
    view.manual === "shown"
      ? `Approve on your phone with your passkey until ${until}, or run the sudo line at the bottom in your own terminal; it approves only this request.`
      : view.run || view.manual === "offer"
        ? `Approve here with sudo or on your phone with your passkey until ${until}.`
        : `Approve on your phone with your passkey until ${until}.`;
  const flags = stored.flags.map((flag) => `! ${explain(flag, stored.argv)}`);
  const review = [clean(stored.claim.reason), "", where, `runs ${stored.exe}`, ...flags, "", command(stored.argv)];
  return [...review, ...(view.manual === "shown" ? ["", approver(input.id)] : [])].join("\n");
}

function ask(input: Offer, view: View): Effect.Effect<Answer> {
  const { forms, sessionID } = input;
  const nonce = crypto.randomUUID();
  const options = [
    ...(view.run
      ? [{ value: `run ${nonce}`, label: "Run it", description: "Approve it with sudo in a terminal window" }]
      : []),
    ...(view.manual === "offer"
      ? [{ value: `manual ${nonce}`, label: "Run manually", description: "Show the sudo line that approves it" }]
      : []),
    { value: `deny ${nonce}`, label: "Deny", description: "Refuse the request" },
  ];
  const read = (value: unknown): Answer => {
    const kind = picks.find((pick) => value === `${pick} ${nonce}`);
    if (kind) return { kind };
    return typeof value === "string" ? { kind: "typed", text: value } : { kind: "dismissed" };
  };
  return Effect.acquireRelease(
    forms
      .create({
        sessionID,
        title: "Run as root",
        metadata: { kind: "approve", turnkeyID: input.id, tool: input.tool },
        fields: [{ key, type: "string", description: body(input, view), options, custom: true, required: true }],
      })
      .pipe(Effect.orDie),
    (form) => forms.cancel({ sessionID, formID: form.id }).pipe(Effect.ignore),
  ).pipe(
    Effect.flatMap((form) =>
      Effect.gen(function* () {
        while (true) {
          const { state } = yield* forms.get({ sessionID, formID: form.id }).pipe(Effect.orDie);
          if (state.status === "cancelled") return { kind: "dismissed" } as const;
          if (state.status === "answered") {
            return read(state.answer[key]);
          }
          yield* Effect.sleep(poll);
        }
      }),
    ),
    Effect.scoped,
  );
}

function approve(kitty: string, input: Offer) {
  const reason = clean(input.stored.claim.reason);
  const args = ["--approve", input.session, reason, command(input.stored.argv), input.id];
  return Effect.acquireRelease(
    Effect.sync(() => window(kitty, { title: `${input.session} — ${reason}`, args, cwd: "/" })),
    (child) =>
      Effect.gen(function* () {
        child.kill();
        const closed = yield* Effect.promise(() => child.exited).pipe(Effect.timeoutOption("2 seconds"));
        if (Option.isNone(closed)) child.kill("SIGKILL");
      }),
  ).pipe(
    Effect.flatMap((child) => Effect.promise(() => Promise.all([new Response(child.stderr).text(), child.exited]))),
    Effect.scoped,
  );
}

function send(socket: string, line: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const conn = connect(socket);
    const stop = () => conn.destroy();
    let data = "";
    signal.addEventListener("abort", stop, { once: true });
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${line}\n`));
    conn.on("data", (chunk) => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end < 0) return;
      resolve(data.slice(0, end));
      conn.end();
    });
    conn.on("error", reject);
    conn.on("close", () => {
      signal.removeEventListener("abort", stop);
      reject(new Error("the daemon closed the connection without a reply"));
    });
  });
}

function deny(socket: string, id: string) {
  return Effect.tryPromise({
    try: (signal) => send(socket, JSON.stringify({ verb: "answer", id, deny: true }), signal),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.flatMap((line) => Schema.decodeUnknownEffect(Reply)(line).pipe(Effect.mapError(String))),
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail("no reply within 5 seconds") }),
    Effect.flatMap((reply) => (reply.ok ? Effect.succeed(true) : Effect.fail(reply.error ?? "refused"))),
    Effect.catch((error) => Effect.logWarning("approve: deny failed", { id, error }).pipe(Effect.as(false))),
  );
}

const blocked = (error: Tool.Error) => Predicate.isTagged(error.error, "Permission.BlockedError");

type Local = { allowed: boolean; permitted: boolean; manual: boolean };

function permit(input: Offer, local: Local) {
  return Effect.gen(function* () {
    if (!local.allowed || local.permitted) return local.allowed;
    const refused = yield* input.permit(approver(input.id)).pipe(
      Effect.as(false),
      Effect.catchIf(blocked, () => Effect.succeed(true)),
    );
    local.allowed = !refused;
    local.permitted = !refused;
    return local.allowed;
  });
}

export function offer(input: Offer, place: Seat): Effect.Effect<Choice | undefined, Tool.Error> {
  const present = Effect.gen(function* () {
    yield* Effect.promise(() => place.turn);
    const local: Local = { allowed: true, permitted: false, manual: false };
    while (true) {
      const screen = local.allowed ? desktop() : undefined;
      const kitty = screen && "kitty" in screen ? screen.kitty : undefined;
      const manual = !local.allowed ? "hidden" : local.manual ? "shown" : "offer";
      const answer = yield* ask(input, { run: kitty !== undefined, manual });
      if (answer.kind === "deny") {
        if (!(yield* deny(input.socket, input.id))) continue;
        settle(input.id);
        return yield* Effect.never;
      }
      if (answer.kind === "typed" || answer.kind === "dismissed") return answer;
      if (!(yield* permit(input, local))) continue;
      if (answer.kind === "manual") local.manual = true;
      else if (kitty !== undefined) yield* approve(kitty, input);
    }
  });
  return Effect.raceFirst(present, Effect.promise(() => place.settled).pipe(Effect.as(undefined)));
}
