import type { Plugin } from "@opencode/plugin/tui";
import { Schema } from "effect";
import type { Wake } from "../sessions/park.ts";
import { retag, tag, title } from "../sessions/tags.ts";

type Data = Plugin.Context["data"]["session"];
type Message = ReturnType<Data["message"]["list"]>[number];

export const source = "mail";
export const batchLimit = { letters: 12, characters: 24_000 };
export const kinds = ["info", "ask"] as const;
export const levels = ["urgent", "important", "standard", "update"] as const;
export const envelope = { closed: "\u{f01ee}", open: "\u{f01ef}" };
export const glyphs: Record<Kind, string> = { info: envelope.closed, ask: "\u{f173a}" };

const fields = {
  source: Schema.Literal(source),
  kind: Schema.Literals(kinds),
  id: Schema.String,
  from: Schema.String,
  sender: Schema.String,
  to: Schema.String,
  recipient: Schema.String,
  subject: Schema.String,
  body: Schema.String,
  sent: Schema.Finite,
  topic: Schema.optionalKey(Schema.String),
  topicSpace: Schema.optionalKey(Schema.String),
  quotes: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  replyTo: Schema.optional(Schema.String),
  completed: Schema.optional(Schema.Literal(true)),
  automation: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      run: Schema.Int,
      work: Schema.optional(Schema.Literal(true)),
    }),
  ),
};

export const Mail = Schema.Struct({ ...fields, level: Schema.Literals(levels) });
const Unleveled = Schema.Struct({
  ...fields,
  level: Schema.optional(Schema.Never),
  urgent: Schema.optional(Schema.Boolean),
});

export type Mail = typeof Mail.Type;
export type Kind = Mail["kind"];
export type Level = Mail["level"];

export const Status = Schema.Literals(["pending", "step", "waking", "queued", "delivered", "ambiguous"]);
export const Letter = Schema.Struct({
  mail: Mail,
  parked: Schema.Boolean,
  delivered: Schema.optional(Schema.Number),
  hostMessageID: Schema.optional(Schema.String),
  status: Schema.optional(Status),
});
export type Letter = typeof Letter.Type;

export const Ledger = Schema.Struct({
  received: Schema.Array(Letter),
  sent: Schema.Array(Letter),
  unreachable: Schema.Array(Schema.String),
});
export type Ledger = typeof Ledger.Type;

export type State = "unread" | "owed" | "waiting" | "asked";
export type Open = { state: State; mail: Mail; peer: string; name: string };

export const plain = (session: Parameters<typeof title>[0]) => retag(title(session), { flags: [] });

export const flat = (text: string) => text.replace(/\s+/gu, " ").trim();

export function mailable(session: { readonly parentID?: string | null; readonly title?: string | null }) {
  const marked = tag(session.title ?? undefined);
  return !session.parentID && !marked?.state && !marked?.flags.includes("refusals");
}

type Leveling = Pick<Mail, "kind" | "replyTo" | "automation"> & { level?: Level; urgent?: boolean };

export function leveled<T extends Leveling>({ urgent, ...mail }: T): Omit<T, "urgent"> & { level: Level } {
  const { level, kind, replyTo, automation } = mail;
  if (level) return { ...mail, level };
  if (automation) return { ...mail, level: automation.work ? "important" : "update" };
  return { ...mail, level: urgent ? "urgent" : kind === "ask" || replyTo ? "important" : "standard" };
}

export const read = (metadata: unknown): Mail | undefined =>
  Schema.is(Mail)(metadata) ? metadata : Schema.is(Unleveled)(metadata) ? leveled(metadata) : undefined;

export const routine = ({ level }: Pick<Mail, "level">) => level === "standard" || level === "update";

export const highest = (counts: Readonly<Record<Level, number>>): Level | undefined =>
  levels.find((level) => counts[level] > 0);

export function confirms(
  wake: Wake | undefined,
  from: string,
  mail: Pick<Mail, "kind" | "replyTo" | "completed" | "body">,
) {
  return (
    wake?.kind === "blocked" &&
    wake.on === from &&
    mail.kind === "info" &&
    !!mail.replyTo &&
    mail.replyTo === wake.request &&
    mail.completed === true &&
    !!mail.body.trim()
  );
}

export const unread = (letter: Pick<Letter, "parked">) => letter.parked;

export function open({ received, sent, unreachable }: Ledger): Open[] {
  const known = new Map([...received, ...sent].map((letter) => [letter.mail.id, letter]));
  const answered = (replies: readonly Letter[], { mail: ask, status }: Letter) =>
    replies.some(({ mail }) => {
      const target = mail.replyTo === undefined ? undefined : known.get(mail.replyTo);
      return (
        mail.from === ask.to &&
        mail.to === ask.from &&
        target?.mail.kind === "ask" &&
        target.mail.from === ask.from &&
        target.mail.to === ask.to &&
        (target.mail.id === ask.id || (!status && !target.status && target.mail.sent > ask.sent))
      );
    });
  const pending = (ask: Letter, peer: string, replies: readonly Letter[]) =>
    ask.mail.kind === "ask" && !unreachable.includes(peer) && !answered(replies, ask);
  const inbound = received.flatMap((letter): Open[] => {
    const { mail } = letter;
    const item = { mail, peer: mail.from, name: mail.sender };
    if (unread(letter)) return [{ ...item, state: "unread" }];
    return pending(letter, mail.from, sent) ? [{ ...item, state: "owed" }] : [];
  });
  const outbound = sent.flatMap((letter): Open[] => {
    const { mail } = letter;
    const item = { mail, peer: mail.to, name: mail.recipient };
    if (letter.parked) return [{ ...item, state: "waiting" }];
    return pending(letter, mail.to, received) ? [{ ...item, state: "asked" }] : [];
  });
  return [...inbound, ...outbound].toSorted((a, b) => b.mail.sent - a.mail.sent);
}

export const received = (messages: readonly Message[]) =>
  messages.flatMap((message) => {
    const mail = message.type === "synthetic" ? read(message.metadata) : undefined;
    return mail ? [{ message, mail }] : [];
  });

export const sent = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.type !== "assistant"
      ? []
      : message.content.flatMap((part) => {
          if (part.type !== "tool" || part.name !== source || part.state.status !== "completed") return [];
          const mail = read(part.state.metadata);
          return mail ? [{ message, part, state: part.state, mail }] : [];
        }),
  );
