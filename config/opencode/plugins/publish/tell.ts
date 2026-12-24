import { Session } from "@opencode/schema/session";
import { Effect, Predicate } from "effect";
import { ineligible } from "../done/state.ts";
import { replaced } from "./history.ts";
import type { Item } from "./item.ts";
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
};

export const tell = Effect.fn("publish.tell")(function* (run: Run, lost: Lost) {
  const { sessionID, messageID, callID, items, formID, why } = lost;
  const session = yield* find(run, sessionID);
  if (!session || ineligible(session) || replaced(run.file, sessionID, messageID)) return;
  const targets = items?.map(({ target }) => JSON.stringify(target)).join(", ");
  yield* run.ctx.session.synthetic({
    sessionID,
    description: "Publish card gone",
    text: `The Publish card${targets ? ` for ${targets}` : ""} is gone because ${why}. Nothing was approved and nothing ran. Check the current state and call publish again only if it is still wanted.`,
    metadata: { source: "publish", state: "withdrawn", callID, ...(formID && { formID }) },
  });
});
