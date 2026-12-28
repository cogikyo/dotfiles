import type { Session } from "@opencode/schema/session";
import { flat } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { halts, humanInput, stopped } from "../sessions/hold.ts";
import { typed } from "./change.ts";
import { written } from "./offer.ts";
import type { Review } from "./review.ts";
import { selected } from "./seats.ts";
import { shorten } from "./summary.ts";

export type Words = { readonly id: string; readonly text: string; readonly at: number };

export const FRESH = "Pass the whole plan as `propose` for a new card.";
const spent: Partial<Record<Review["state"], string>> = {
  approved: "That plan already started, and one yes starts one plan once.",
  dismissed: `The user dismissed that plan. ${FRESH}`,
  delayed: `The user delayed that plan. ${FRESH}`,
  recheck: `The user asked to double-check that plan. ${FRESH}`,
};

export function spentBy(file: string, row: Review, session: Session.Info) {
  const stop = stopped(session);
  if ((stop && stop.seq > row.sequence) || opened(file, (db) => halts(db, session)))
    return `The user pressed Stop after that plan. ${FRESH}`;
  return (
    spent[row.state] ??
    (row.edits !== undefined
      ? `The user picked ${selected(row.edits)}. The original plan cannot start. ${FRESH}`
      : undefined)
  );
}

const waiting = `
  SELECT 1 FROM session_inbox WHERE session_id = ? AND (type = 'move' OR (${humanInput("payload", "lab")})
    OR (type = 'synthetic' AND payload ->> '$.metadata.state' = 'answered' AND CASE payload ->> '$.metadata.source'
      WHEN 'question' THEN coalesce(payload ->> '$.metadata.by', 'user') = 'user'
      WHEN 'publish' THEN 1 END))
  LIMIT 1`;

const newest = `
  SELECT id, type, time_created AS delivered, data -> '$.metadata.seen_at' AS seen, data -> '$.metadata.plan' AS plan,
    CASE WHEN json_type(data, '$.metadata.post') IS NULL THEN coalesce(data ->> '$.text', '') END AS text
  FROM session_message
  WHERE session_id = ?1 AND seq > ?2
    AND (json_type(data, '$.metadata.seen_at') IS NOT NULL OR substr(id, 5, 12) > substr(?3, 5, 12))
    AND (${typed} OR (?4 IS NULL AND type = 'synthetic' AND data ->> '$.metadata.source' = 'workflow'
      AND data ->> '$.metadata.state' = 'revise' AND data ->> '$.metadata.formID' = ?3))
  ORDER BY seq DESC LIMIT 1`;

const letter = String.raw`[\p{L}\p{N}]`;

function quoted(words: string, text: string) {
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(words)) return;
  return new RegExp(`(?<!${letter})${RegExp.escape(flat(words))}(?!${letter})`, "iu").exec(flat(text))?.[0];
}

type Last = {
  readonly id: string;
  readonly type: string;
  readonly delivered: number;
  readonly text: string | null;
  readonly seen: string | null;
  readonly plan: string | null;
};

function checkOpening(at: number | undefined, seen: unknown) {
  if (at === undefined) throw new Error(`Not started. I can't confirm this plan's card ever opened. ${FRESH}`);
  if (typeof seen !== "number" || !Number.isSafeInteger(seen) || seen <= at)
    throw new Error(`Not started. The phone's view was too old for this plan. ${FRESH}`);
}

export function heard(
  file: string,
  { sessionID, sequence, formID, feedbackAt }: Review,
  words: string,
  openedAt?: number,
): Words {
  const { unread, last } = opened(file, (db) => ({
    unread: db.query(waiting).get(sessionID),
    last: db
      .query<Last, [string, number, string, number | null]>(newest)
      .get(sessionID, sequence, formID, feedbackAt ?? null),
  }));
  if (unread)
    throw new Error(
      "Not started. Something newer from the user is waiting. Read it before you take anything as a yes.",
    );
  const seen = last?.seen == null ? last?.delivered : JSON.parse(last.seen);
  if (
    feedbackAt !== undefined &&
    (!last || last.delivered <= feedbackAt || !Number.isSafeInteger(seen) || seen <= feedbackAt)
  )
    throw new Error("Not started. Feedback requests changes. Wait for a newer yes in chat or propose the changes.");
  if (!last)
    throw new Error("Not started. The user has typed nothing since you offered this plan, so wait for their answer.");
  if (last.plan !== null) {
    if (last.type !== "user" || JSON.parse(last.plan) !== formID)
      throw new Error(`Not started. The plan card from Lab doesn't match this plan. ${FRESH}`);
  } else if (last.seen !== null) checkOpening(openedAt, seen);
  const text = last.type === "user" ? last.text : written(last.text ?? "");
  if (text === null || text === undefined)
    throw new Error(
      `Not started. The user's newest words, ${last.id}, approve a post or come with changes made on the plan's card, so they aren't a yes to this plan as offered. Propose the changed plan, or wait for a clear yes.`,
    );
  const quote = quoted(words, text);
  if (quote === undefined)
    throw new Error(
      `Not started. \`yes\` must be the user's own words from the newest thing they typed since the plan, ${last.id}: "${shorten(flat(text) || "(no text)", 240)}". Start it only if that is a clear yes to the plan.`,
    );
  const at =
    last.type !== "user"
      ? (openedAt ?? 0)
      : Number.isSafeInteger(seen)
        ? Math.min(seen, last.delivered)
        : last.delivered;
  return { id: last.id, text: quote, at };
}
