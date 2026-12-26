import type { Session } from "@opencode/schema/session";
import { Effect } from "effect";
import { HttpServerRespondable, HttpServerResponse } from "effect/http";
import { isDeepStrictEqual } from "node:util";
import { humanUser, stopped } from "../sessions/hold.ts";
import { bound } from "./answer.ts";
import { digest, type Prompt, send, sends, yes } from "./item.ts";
import { cardOnly } from "./offer.ts";
import { type Entry, offers, type Run, withdrawn } from "./pending.ts";
import type { Saved } from "./saved.ts";

type Said = {
  readonly sessionID: Session.ID;
  readonly messageID: string;
  readonly prompt: Prompt;
  readonly metadata?: Record<string, unknown>;
  readonly delivery: string;
};

class Refused extends Error {
  constructor(
    why: string,
    readonly reason?: string,
  ) {
    super(`Nothing was approved. ${why}`);
  }

  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.json(
      { _tag: "InvalidRequestError", message: this.message, reason: this.reason },
      { status: 400 },
    );
  }
}
const refuse = (why: string, reason?: "session_changed") => Effect.die(new Refused(why, reason));
const back = () => refuse("The session took that Publish card back. Check for a new one.");

function* checkCard(run: Run, { sessionID, metadata = {} }: Said, offer: Entry | Saved) {
  const { post, seen_at: seen } = metadata;
  if (post === undefined) return;
  if (seen === undefined) return yield* refuse("That post is no longer open.");
  const form = "context" in offer ? offer.form?.id : yield* run.saves.form(sessionID, offer);
  const items = offer.rows.map(({ item }) => item);
  if (!form || !isDeepStrictEqual(post, { form, digest: digest({ form, root: sessionID, items }) }))
    return yield* refuse("That card doesn't match the latest offer. Check the latest card.", "session_changed");
}

export const heard = Effect.fn("publish.heard")(function* (run: Run, said: Said) {
  const { sessionID, messageID, prompt, metadata = {} } = said;
  const { origin, ...others } = metadata;
  const { seen_at: seen, post } = metadata;
  const entry: Entry | undefined = offers.get(sessionID);
  if (!entry && post !== undefined && seen === undefined) return yield* refuse("That post is no longer open.");
  if (!send(prompt.text) || (entry && entry.owner !== run)) return;
  const offer = entry ?? (yield* run.saves.lost(sessionID));
  if (!offer) return post === undefined ? undefined : yield* refuse("That offer is no longer available.");
  if (!humanUser(messageID, origin === "lab" ? others : metadata))
    return entry ? yield* refuse("Only Cullyn can approve an open card.") : undefined;
  if (said.delivery !== "steer")
    return yield* refuse("A queued message can't approve anything, so send it now instead.");
  if (prompt.files?.length || prompt.agents?.length || prompt.skills?.length)
    return yield* refuse("Send only those words, with nothing attached.");
  const held = offer.rows.find(({ item }) => cardOnly(item))?.item;
  const byTime = !held && post === undefined;
  if (
    seen !== undefined &&
    (typeof seen !== "number" || !Number.isSafeInteger(seen) || seen <= (byTime ? offer.startedAt : 0))
  )
    return yield* refuse(
      "Your phone's view was too old for this offer. Check the latest card.",
      byTime ? "session_changed" : undefined,
    );
  if (!held) {
    yield* checkCard(run, said, offer);
    if (yield* run.saves.withdrawn(sessionID))
      return yield* refuse(
        "The session took its last card back, and the new one hasn't opened yet. Wait for the card.",
      );
    if (entry && withdrawn(entry)) return yield* back();
    const callID = "context" in offer ? offer.context.id : offer.callID;
    return void run.typed.set(messageID, { sessionID, callID });
  }
  if (entry && withdrawn(entry)) return yield* back();
  if (!entry?.form || !entry.confirmed || !sends(bound(entry, entry.form.id), prompt, post))
    return yield* refuse(
      `${held.id} is a ${cardOnly(held)}, so it needs its card. If you can't see the card, ask for it again.`,
    );
  const stop = stopped(yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie));
  if (stop && stop.at > entry.startedAt) return yield* refuse("You hit Stop after it was offered, so use its card.");
  if (withdrawn(entry)) return yield* back();
  entry.chat = { messageID };
});

export const approve = Effect.fn("publish.said")(function* (run: Run, entry: Entry, chat: NonNullable<Entry["chat"]>) {
  const { sessionID } = entry.context;
  const { id: formID } = entry.form!;
  chat.admitted = true;
  chat.settled = yield* run.api
    .reply({ sessionID, formID, answer: { decision: [yes(digest(bound(entry, formID)), "i1")] } })
    .pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("publish: chat did not settle the offer", { sessionID, cause }).pipe(Effect.as(false)),
      ),
    );
});
