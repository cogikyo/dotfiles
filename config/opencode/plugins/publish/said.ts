import { Effect } from "effect";
import { humanUser } from "../sessions/hold.ts";
import { bound } from "./answer.ts";
import { digest, type Prompt, send, sends, yes } from "./item.ts";
import { type Entry, offers, type Run } from "./pending.ts";

type Said = {
  readonly sessionID: string;
  readonly messageID: string;
  readonly prompt: Prompt;
  readonly metadata?: Record<string, unknown>;
  readonly delivery: string;
};

function fits(entry: Entry, { messageID, prompt, delivery, metadata = {} }: Said) {
  const { origin, ...others } = metadata;
  const { form, confirmed } = entry;
  if (delivery !== "steer" || !form || !confirmed) return false;
  if (!humanUser(messageID, origin === "lab" ? others : metadata)) return false;
  return sends(bound(entry, form.id), prompt, metadata.post);
}

export function heard(run: Run, said: Said) {
  const entry = offers.get(said.sessionID);
  if (!entry && said.metadata?.post !== undefined)
    return Effect.die(new Error("Nothing was sent. That post is no longer open."));
  if (!entry) return Effect.void;
  if (!run.owned.has(entry) || !send(said.prompt.text)) return Effect.void;
  if (!fits(entry, said))
    return Effect.die(new Error("Nothing was approved. Chat can only approve one post you can see, so use the card."));
  entry.chat = { messageID: said.messageID };
  return Effect.void;
}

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
