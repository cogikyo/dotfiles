import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { humanUser } from "../sessions/hold.ts";
import { bound } from "./answer.ts";
import { digest, send, yes } from "./item.ts";
import { type Entry, offers, type Run } from "./pending.ts";

type Prompt = {
  readonly text: string;
  readonly files?: readonly unknown[];
  readonly agents?: readonly unknown[];
  readonly skills?: readonly unknown[];
};
type Said = {
  readonly sessionID: string;
  readonly messageID: string;
  readonly prompt: Prompt;
  readonly metadata?: Record<string, unknown>;
  readonly delivery: string;
};

const mark = (entry: Entry, form: string) => digest(bound(entry, form));

function fits(entry: Entry, { messageID, prompt, delivery, metadata = {} }: Said) {
  const { origin, ...others } = metadata;
  const { form, confirmed, rows } = entry;
  if (delivery !== "steer") return false;
  if (!form || !confirmed || rows.length !== 1 || rows[0].item.kind !== "post") return false;
  if (prompt.files?.length || prompt.agents?.length || prompt.skills?.length) return false;
  if (!humanUser(messageID, origin === "lab" ? others : metadata)) return false;
  return isDeepStrictEqual(metadata.post, { form: form.id, digest: mark(entry, form.id) });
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
    .reply({ sessionID, formID, answer: { decision: [yes(mark(entry, formID), "i1")] } })
    .pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("publish: chat did not settle the offer", { sessionID, cause }).pipe(Effect.as(false)),
      ),
    );
});
