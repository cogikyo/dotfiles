import { Schema } from "effect";
import { RootID } from "../drive/rpc.ts";
import { eligible, type LiveSession } from "./roles.ts";
import { tag } from "./tags.ts";

export const Reason = Schema.String.check(
  Schema.isMaxCodePoints(120),
  Schema.isPattern(/^[^\s\p{Cc}\p{Cs}](?:[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]*[^\s\p{Cc}\p{Cs}])?$/u, {
    expected: "a trimmed, nonblank line without control characters",
  }),
);

const Mark = Schema.Struct({
  root: RootID,
  messageID: Schema.String.check(Schema.isPattern(/^msg_[A-Za-z0-9_-]+$/u)),
  reason: Reason,
});
export type Mark = typeof Mark.Type;
const valid = Schema.is(Mark);

export function attention(session: LiveSession | undefined, value = session?.metadata?.attention) {
  if (
    session &&
    valid(value) &&
    value.root === session.id &&
    eligible(session) &&
    !session.id.startsWith("ses_aut_") &&
    session.metadata?.automation === undefined &&
    !tag(session.title)?.flags.includes("refusals")
  )
    return value;
}
