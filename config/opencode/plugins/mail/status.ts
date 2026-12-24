import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { screen } from "../sessions/inventory.ts";
import { highest, type Letter, type Level, levels, unread } from "./mail.ts";
import type { Receipts } from "./receipts.ts";
import { caps, Preview, type Status } from "./rpc.ts";
import { verifyInbox, waiting } from "./store.ts";

function tally(items: readonly Letter[]) {
  const counts: Record<Level, number> = { urgent: 0, important: 0, standard: 0, update: 0 };
  for (const { mail } of items) counts[mail.level]++;
  return counts;
}

type Inbox = { db: Database; hidden: ReadonlySet<string> };

function inbox(box: Receipts, { db, hidden }: Inbox, sessionID: string, mode: "snapshot" | "preview") {
  const old = waiting(db, sessionID).filter((letter) => !hidden.has(letter.mail.from));
  const items = [...old, ...box.unread(db, sessionID, hidden, mode)].filter(unread);
  if (items.length > caps.unread) throw new Error("mail: unread limit exceeded");
  if (mode === "preview") verifyInbox(db, sessionID, hidden, items);
  return items;
}

function counts(box: Receipts, rootIDs?: readonly string[]) {
  return box.snapshot((db) => {
    const { roots, hidden } = screen(db);
    const requested = rootIDs ?? [
      ...new Set([
        ...box.db
          .query<{ recipient: string }, [string]>(`SELECT DISTINCT recipient FROM receipt
          WHERE host=? AND status NOT IN ('delivered','abandoned')`)
          .all(box.host)
          .map((row) => row.recipient),
        ...db
          .query<{ id: string }, []>(`SELECT DISTINCT session_id AS id FROM session_inbox
          WHERE type='synthetic' AND payload ->> '$.metadata.source'='mail'`)
          .all()
          .map((row) => row.id),
      ]),
    ];
    return requested
      .filter((id) => roots.has(id))
      .map((sessionID) => {
        const items = inbox(box, { db, hidden }, sessionID, "snapshot");
        return { sessionID, unread: items.length, levels: tally(items) };
      });
  });
}

export function parked(box: Receipts) {
  return counts(box).flatMap((row) => {
    const level = highest(row.levels);
    return level ? [{ sessionID: row.sessionID, level }] : [];
  });
}

export async function preview(box: Receipts, sessionID: string, receipt?: string): Promise<Preview> {
  if (box.db.filename !== ":memory:" && !existsSync(box.db.filename)) throw new Error("mail: inbox unavailable");
  return box.snapshot((db) => {
    const { roots, hidden } = screen(db);
    if (
      !roots.has(sessionID) ||
      db.query("SELECT 1 FROM session_v2 WHERE id=? AND json_type(metadata,'$.automation') IS NOT NULL").get(sessionID)
    )
      return { total: 0, levels: tally([]), letters: [] };
    const items = inbox(box, { db, hidden }, sessionID, "preview");
    const page = items
      .toSorted((a, b) => levels.indexOf(a.mail.level) - levels.indexOf(b.mail.level) || b.mail.sent - a.mail.sent)
      .slice(0, caps.preview);
    const letters = page.map(({ mail, status: phase }): Preview["letters"][number] => ({
      id: mail.id,
      from: mail.automation ? "" : mail.from,
      sender: mail.automation ? "" : mail.sender,
      subject: mail.subject,
      kind: mail.automation ? "notice" : mail.kind,
      level: mail.level,
      sent: mail.sent,
      state: phase === "pending" ? "waiting" : phase === "ambiguous" ? "uncertain" : "moving",
    }));
    const selected = page.find(({ mail }) => mail.id === receipt);
    return Preview.make({
      total: items.length,
      levels: tally(items),
      letters,
      ...(selected && { body: selected.mail.body }),
    });
  });
}

export const status = (box: Receipts, rootIDs: readonly string[]): Status => ({ counts: counts(box, rootIDs) });
