import { Effect, Schema } from "effect";

const shut = Schema.is(
  Schema.Struct({
    _tag: Schema.Literals(["Session.NotFoundError", "SessionNotFoundError", "Session.ClosedError"]),
  }),
);
const repeated = Schema.is(
  Schema.Struct({ _tag: Schema.Literals(["Session.SyntheticConflictError", "ConflictError"]) }),
);

export const arrived = <A, E, R>(sent: Effect.Effect<A, E, R>) =>
  sent.pipe(
    Effect.as(true),
    Effect.catchIf(repeated, () => Effect.succeed(true)),
    Effect.catchIf(shut, () => Effect.succeed(false)),
  );

export async function alert(title: string, text: string) {
  const proc = Bun.spawn(["notify-send", "--app-name=OpenCode", "--urgency=critical", title, text], {
    stderr: "pipe",
  });
  const said = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(`notify-send: ${said.trim()}`);
}
