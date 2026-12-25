import type { Session } from "@opencode/schema/session";
import { Effect } from "effect";
import { HttpServerRespondable, HttpServerResponse } from "effect/http";
import { humanUser, stopped } from "../sessions/hold.ts";
import { bound } from "./answer.ts";
import { digest, type Prompt, send, sends, yes } from "./item.ts";
import { cardOnly } from "./offer.ts";
import { type Entry, offers, type Run } from "./pending.ts";

type Said = {
  readonly sessionID: Session.ID;
  readonly messageID: string;
  readonly prompt: Prompt;
  readonly metadata?: Record<string, unknown>;
  readonly delivery: string;
};

class Refused extends Error {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.json({ _tag: "InvalidRequestError", message: this.message }, { status: 400 });
  }
}
const refuse = (why: string) => Effect.die(new Refused(`Nothing was approved. ${why}`));

export const heard = Effect.fn("publish.heard")(function* (run: Run, said: Said) {
  const { sessionID, messageID, prompt, delivery, metadata = {} } = said;
  const { origin, ...others } = metadata;
  const entry: Entry | undefined = offers.get(sessionID);
  if (!entry && metadata.post !== undefined) return yield* refuse("That post is no longer open.");
  if (!send(prompt.text) || (entry && entry.owner !== run.owned)) return;
  const saved = entry ? undefined : yield* run.saves.lost(sessionID);
  const callID = entry?.context.id ?? saved?.callID;
  if (!callID) return;
  if (!humanUser(messageID, origin === "lab" ? others : metadata))
    return entry ? yield* refuse("Only Cullyn can approve an open card.") : undefined;
  if (delivery !== "steer") return yield* refuse("A queued message can't approve anything, so send it now instead.");
  if (prompt.files?.length || prompt.agents?.length || prompt.skills?.length)
    return yield* refuse("Send only those words, with nothing attached.");
  const held = entry?.rows.find(({ item }) => cardOnly(item))?.item;
  if (!entry || (!held && metadata.post === undefined)) return void run.typed.set(messageID, { sessionID, callID });
  const { form, confirmed } = entry;
  if (!form || !confirmed || !sends(bound(entry, form.id), prompt, metadata.post))
    return yield* refuse(
      held
        ? `${held.id} is a ${cardOnly(held)}, so it needs its card. If you can't see the card, ask for it again.`
        : "That post is no longer open.",
    );
  const stop = stopped(yield* run.ctx.session.get({ sessionID }).pipe(Effect.orDie));
  if (stop && stop.at > entry.startedAt) return yield* refuse("You hit Stop after it was offered, so use its card.");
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
