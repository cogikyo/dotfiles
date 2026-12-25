import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { admission, onPublishReleased, publishPending, tryReserveAdmission } from "../publish/pending.ts";
import { holding } from "../publish/saved.ts";
import { dismissed, Question, releasing } from "../question/ledger.ts";
import { reviewing } from "../workflow/review.ts";
import { opened } from "./store.ts";

type Listener = (sessionID: string) => void;

declare global {
  var mailDecisions: Map<string, Set<symbol>> | undefined;
  var mailReleased: Set<Listener> | undefined;
}

const decisions = (globalThis.mailDecisions ??= new Map());
const listeners = (globalThis.mailReleased ??= new Set());

export const waiting = (question: Question, scope?: "tree") =>
  releasing(question) ||
  question.notices.some(
    (notice) =>
      notice.to === question.asker &&
      !notice.delivered &&
      (!scope ||
        notice.state === "answered" ||
        (question.state === "closed" && dismissed(question, notice) && !notice.forwarded)),
  );

const ledger = `plugin:${Buffer.from("question", "utf16le").swap16().toString("hex")}:q/*`;

export function clearOfCards(db: Database, id: string, scope?: "tree") {
  return !db
    .query<{ value: string }, [string, string, string]>("SELECT value FROM kv WHERE key GLOB ? AND value ->> ? = ?")
    .all(ledger, scope ? "$.root" : "$.asker", id)
    .map(({ value }) => JSON.parse(value))
    .some((value) => Schema.is(Question)(value) && waiting(value, scope));
}

export function released(listener: Listener) {
  const stop = onPublishReleased(listener);
  listeners.add(listener);
  return () => {
    stop();
    listeners.delete(listener);
  };
}

export function reconsider(id: string) {
  for (const listener of listeners) queueMicrotask(() => listener(id));
}

export function protect(id: string, kind?: "workflow") {
  if (admission(id)) throw new Error("Session input is being admitted. No decision was registered.");
  const owners = decisions.get(id) ?? new Set<symbol>();
  const token = Symbol(kind);
  owners.add(token);
  decisions.set(id, owners);
  return () => {
    if (!owners.delete(token) || owners.size) return;
    decisions.delete(id);
    reconsider(id);
  };
}

export const deciding = (file: string | undefined, id: string) =>
  decisions.has(id) || publishPending(id) || (file !== undefined && (!!holding(file, id) || !!reviewing(file, id)));

const asked = "SELECT 1 FROM kv WHERE key GLOB ? AND value ->> '$.state' = 'open' AND value ->> '$.root' = ? LIMIT 1";

/** Whether Cullyn would lose a card if this session closed or parked. Question cards don't count as deciding. */
export const showing = (file: string, id: string) =>
  deciding(file, id) || opened(file, (db) => !!db.query(asked).get(ledger, id));

export function yields(file: string, id: string) {
  const owners = decisions.get(id);
  return (
    !publishPending(id) &&
    !holding(file, id) &&
    (!owners || [...owners].every((token) => token.description === "workflow")) &&
    reviewing(file, id) === "open"
  );
}

export const reserve = (file: string, id: string, urgent = false) =>
  !deciding(file, id) || (urgent && yields(file, id)) ? tryReserveAdmission(id) : undefined;

export function sequence(file: string, sessionID: string) {
  return opened(file, (db) => {
    const row = db
      .query<{ seq: number }, [string]>("SELECT seq FROM event_sequence WHERE aggregate_id=?")
      .get(sessionID);
    if (!row) throw new Error("Decision has no session event position.");
    return row.seq;
  });
}

export function atCall(file: string, { sessionID, messageID }: { sessionID: string; messageID: string }) {
  return opened(file, (db) => {
    const row = db
      .query<{ sequence: number; messageSeq: number }, [string, string]>(
        `SELECT e.seq AS sequence, m.seq AS messageSeq
         FROM session_message m JOIN event_sequence e ON e.aggregate_id=m.session_id
         WHERE m.session_id=? AND m.id=? AND m.type='assistant' AND e.seq>=m.seq`,
      )
      .get(sessionID, messageID);
    if (!row) throw new Error("Decision has no session event position.");
    return row;
  });
}

export function follows(
  event: { data: object; durable?: { aggregateID: string; seq: number } },
  after: number | undefined,
) {
  return (
    after !== undefined &&
    "sessionID" in event.data &&
    !!event.durable &&
    event.durable.aggregateID === event.data.sessionID &&
    event.durable.seq > after
  );
}
