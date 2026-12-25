import { Session } from "@opencode/schema/session";
import { Effect, Predicate } from "effect";
import { ineligible } from "../done/state.ts";
import { mourned, replies } from "./history.ts";
import type { Item } from "./item.ts";
import { name } from "./offer.ts";
import type { Run } from "./pending.ts";

const missing = (error: unknown) =>
  Predicate.isTagged(error, "Session.NotFoundError") || Predicate.isTagged(error, "SessionNotFoundError");

export const find = (run: Run, sessionID: string) =>
  run.ctx.session
    .get({ sessionID: Session.ID.make(sessionID) })
    .pipe(Effect.catchIf(missing, () => Effect.succeed(undefined)));

type Lost = {
  sessionID: Session.ID;
  messageID: string;
  callID: string;
  items?: readonly Item[];
  formID?: string;
  why: string;
  typed?: boolean;
};

export const tell = Effect.fn("publish.tell")(function* (run: Run, lost: Lost) {
  const { sessionID, callID, items, formID, why, typed } = lost;
  const session = yield* find(run, sessionID);
  if (!session || ineligible(session)) return;
  if (!typed) {
    const said = replies(run.file, lost);
    if (!said || (said.includes(false) && !said.includes(true)) || mourned(run.file, sessionID, callID)) return;
  }
  const cards = items?.map((item) => {
    const target = JSON.stringify(item.target);
    return name(item) === item.target ? target : `${name(item)} (${target})`;
  });
  const start = typed
    ? 'Cullyn typed "just send it", but'
    : `The Publish card${cards ? ` for ${cards.join(", ")}` : ""} is gone because`;
  yield* run.ctx.session.synthetic({
    sessionID,
    description: typed ? '"Just send it" approved nothing' : "Publish card gone",
    text: `${start} ${why}. Nothing was approved and nothing ran. Check the current state and call publish again only if it is still wanted.`,
    metadata: { source: "publish", state: "withdrawn", callID, ...(formID && { formID }) },
    resume: session.outcome !== "interrupted",
  });
});
