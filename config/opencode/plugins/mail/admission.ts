import { admission, onPublishReleased, publishPending, tryReserveAdmission } from "../publish/pending.ts";
import { reviewing } from "../workflow/review.ts";
import { opened } from "./store.ts";

type Listener = (sessionID: string) => void;
type Cards = (sessionID: string) => Promise<boolean>;

declare global {
  var mailDecisions: Map<string, Set<symbol>> | undefined;
  var mailReleased: Set<Listener> | undefined;
  var mailCards: Map<string, Set<Cards>> | undefined;
}

const decisions = (globalThis.mailDecisions ??= new Map());
const listeners = (globalThis.mailReleased ??= new Set());
const cards = (globalThis.mailCards ??= new Map<string, Set<Cards>>());
const cardKey = (file: string, scope?: "tree") => (scope ? JSON.stringify([file, scope]) : file);

export function questions(file: string, waiting: Cards, scope?: "tree") {
  const key = cardKey(file, scope);
  const owners = cards.get(key) ?? new Set<Cards>();
  owners.add(waiting);
  cards.set(key, owners);
  return () => {
    if (owners.delete(waiting) && !owners.size) cards.delete(key);
  };
}

export async function clearOfCards(file: string, id: string, scope?: "tree") {
  const owners = cards.get(cardKey(file, scope));
  if (!owners) return false;
  const waiting = owners.values().next().value;
  return !!waiting && !(await waiting(id)) && owners.has(waiting);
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

export function protect(id: string) {
  if (admission(id)) throw new Error("Session input is being admitted. No decision was registered.");
  const owners = decisions.get(id) ?? new Set<symbol>();
  const token = Symbol();
  owners.add(token);
  decisions.set(id, owners);
  return () => {
    if (!owners.delete(token) || owners.size) return;
    decisions.delete(id);
    reconsider(id);
  };
}

export async function openCard(id: string, save: () => Promise<void>): Promise<void> {
  const pending = admission(id);
  if (pending) return pending.then(() => openCard(id, save));
  const release = protect(id);
  try {
    await save();
  } finally {
    release();
  }
}

export const deciding = (file: string | undefined, id: string) =>
  decisions.has(id) || publishPending(id) || (file !== undefined && reviewing(file, id));
export const reserve = (file: string, id: string) =>
  decisions.has(id) || reviewing(file, id) ? undefined : tryReserveAdmission(id);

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
