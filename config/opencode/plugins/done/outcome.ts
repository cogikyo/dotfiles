import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Effect, Schedule, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";

const causes = [
  "session.inbox.enqueued",
  "session.execution.started",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;
type Cause = (typeof causes)[number];

export const Stored = Schema.Struct({
  formID: Schema.String,
  state: Schema.Literals(["keep", "withdrawn"]),
  wrong: Schema.optionalKey(Schema.Boolean),
  cause: Schema.optional(Schema.Literals(causes)),
  at: Schema.Finite,
});
export type Stored = typeof Stored.Type;

type Ref = { sessionID: string; messageID: string; callID: string };
type Reader = (ref: Ref) => Promise<Stored | undefined>;
type Forms = SessionApi<unknown>["form"];
export type Offer = {
  ctx: Plugin.Context;
  api: Forms;
  context: Tool.Context;
  info: Form.Info;
  events: ("form.replied" | "form.cancelled")[];
};

declare global {
  var doneReaders: Map<string, Set<Reader>> | undefined;
}

const readers = (globalThis.doneReaders ??= new Map());
const decode = Schema.decodeUnknownEffect(Stored);
const key = ({ sessionID, messageID, callID }: Ref) => `outcome/${sessionID}/${messageID}/${callID}`;
export const kept = (answer?: Form.Answer) => !!answer && Object.keys(answer).length === 1 && answer.q0 === "keep";
export const system = (cause?: string): cause is Cause => causes.some((known) => known === cause);
const settling = { times: 3, schedule: Schedule.spaced("10 millis") };

export const register = (ctx: Plugin.Context) =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context());
    const reader: Reader = (ref) =>
      run(
        ctx.storage
          .get(key(ref))
          .pipe(Effect.flatMap((value) => (value === undefined ? Effect.succeed(undefined) : decode(value)))),
      );
    const channel = readers.get(ctx.app.channel) ?? new Set();
    readers.set(ctx.app.channel, channel.add(reader));
    yield* Effect.addFinalizer(() => Effect.sync(() => channel.delete(reader)));
  });

export function recorded(channel: string, ref: Ref) {
  const [reader] = readers.get(channel) ?? [];
  if (!reader) return Promise.reject(new Error("Done outcomes are not loaded"));
  return reader(ref);
}

export const premature = Effect.fn("done.premature")(function* (ctx: Plugin.Context, sessionID: string) {
  let last: Stored | undefined;
  let after: string | undefined;
  do {
    const page = yield* ctx.storage.scan({ prefix: `outcome/${sessionID}/`, after, limit: 1000 });
    for (const { value } of page.entries) if (Schema.is(Stored)(value) && (!last || value.at > last.at)) last = value;
    after = page.next;
  } while (after);
  return last?.wrong === true;
});

export const readback = (api: Forms, info: Form.Info) =>
  api
    .get({ sessionID: info.sessionID, formID: info.id })
    .pipe(Effect.repeat({ while: ({ state }) => state.status === "pending", ...settling }));

const remember = ({ ctx, context, info }: Offer, stored: Omit<Stored, "formID" | "at">) =>
  ctx.storage
    .set(key({ ...context, callID: context.id }), { ...stored, formID: info.id, at: Date.now() })
    .pipe(Effect.catchCause((cause) => Effect.logWarning("done: outcome not recorded", { cause })));

const unconfirmed = Effect.catchCause((cause) => Effect.logWarning("done: offer release unconfirmed", { cause }));

export function keep(offer: Offer, answer: Form.Answer | undefined) {
  if (!kept(answer)) return Effect.void;
  const field = offer.info.fields[0];
  const wrong = field.type !== "string" || field.default !== "keep";
  return readback(offer.api, offer.info).pipe(
    Effect.flatMap(({ state, ...stored }) =>
      state.status === "answered" && kept(state.answer) && isDeepStrictEqual(offer.info, stored)
        ? remember(offer, { state: "keep", wrong })
        : Effect.void,
    ),
    unconfirmed,
  );
}

export const withdraw = (offer: Offer, cause: Cause) =>
  Effect.gen(function* () {
    const ref = { sessionID: offer.info.sessionID, formID: offer.info.id };
    const message = `Done withdrew this offer: ${cause}`;
    const own = yield* offer.api.cancel({ ...ref, message }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!own) return;
    yield* Effect.sync(() => offer.events.length).pipe(Effect.repeat({ until: (count) => count > 0, ...settling }));
    yield* Effect.sleep("10 millis");
    const { state, ...stored } = yield* offer.api.get(ref);
    if (
      isDeepStrictEqual(offer.events, ["form.cancelled"]) &&
      state.status === "cancelled" &&
      state.message === message &&
      isDeepStrictEqual(offer.info, stored)
    )
      yield* remember(offer, { state: "withdrawn", cause });
  }).pipe(unconfirmed);
