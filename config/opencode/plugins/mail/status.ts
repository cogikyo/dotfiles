import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { screen } from "../sessions/inventory.ts";
import { conflict, type Forms } from "./advice.ts";
import { unread } from "./mail.ts";
import type { Receipts } from "./receipts.ts";
import { caps, Preview, type Status } from "./rpc.ts";
import { verifyInbox, waiting } from "./store.ts";

type Inbox = { db: Database; hidden: ReadonlySet<string> };

function inbox(box: Receipts, { db, hidden }: Inbox, sessionID: string, mode: "snapshot" | "preview") {
  const old = waiting(db, sessionID).filter((letter) => !hidden.has(letter.mail.from));
  const items = [...old, ...box.unread(db, sessionID, hidden, mode)].filter(unread);
  if (items.length > caps.unread) throw new Error("mail: unread limit exceeded");
  if (mode === "preview") verifyInbox(db, sessionID, hidden, items);
  return { items, total: items.length, urgent: items.filter((item) => item.mail.urgent).length };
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
        const { total, urgent } = inbox(box, { db, hidden }, sessionID, "snapshot");
        return { sessionID, unread: total, urgent };
      });
  });
}

export function parked(box: Receipts) {
  return counts(box)
    .filter((row) => row.unread)
    .map((row) => row.sessionID);
}

export async function preview(box: Receipts, sessionID: string, receipt?: string): Promise<Preview> {
  if (box.db.filename !== ":memory:" && !existsSync(box.db.filename)) throw new Error("mail: inbox unavailable");
  return box.snapshot((db) => {
    const { roots, hidden } = screen(db);
    if (
      !roots.has(sessionID) ||
      db.query("SELECT 1 FROM session_v2 WHERE id=? AND json_type(metadata,'$.automation') IS NOT NULL").get(sessionID)
    )
      return { total: 0, urgent: 0, letters: [] };
    const { items, total, urgent } = inbox(box, { db, hidden }, sessionID, "preview");
    const page = items
      .toSorted((a, b) => Number(!!b.mail.urgent) - Number(!!a.mail.urgent) || b.mail.sent - a.mail.sent)
      .slice(0, caps.preview);
    const letters = page.map(({ mail, status: phase }): Preview["letters"][number] => ({
      id: mail.id,
      from: mail.automation ? "" : mail.from,
      sender: mail.automation ? "" : mail.sender,
      subject: mail.subject,
      kind: mail.automation ? "notice" : mail.kind,
      urgent: mail.urgent ?? false,
      sent: mail.sent,
      state: phase === "pending" ? "waiting" : phase === "ambiguous" ? "uncertain" : "moving",
    }));
    const selected = page.find(({ mail }) => mail.id === receipt);
    return Preview.make({ total, urgent, letters, ...(selected && { body: selected.mail.body }) });
  });
}

export async function status(box: Receipts, rootIDs: readonly string[], forms: Forms): Promise<Status> {
  const candidates = box.db
    .query<{ sessionID: string; formID: string }, [string]>(`
    SELECT DISTINCT recipient AS sessionID,warning ->> '$.decision.id' AS formID FROM triage
    WHERE host=? AND warning IS NOT NULL ORDER BY started DESC LIMIT ${caps.conflicts}`)
    .all(box.host);
  const visible = candidates.length && box.snapshot((db) => screen(db).roots);
  const checked = await Promise.allSettled(
    candidates.map(
      async (row) => visible && visible.has(row.sessionID) && (await conflict(box, row.sessionID, row.formID, forms)),
    ),
  );
  const conflicts = candidates.filter((_, index) => {
    const check = checked[index];
    return check.status === "fulfilled" && check.value;
  });
  return { counts: counts(box, rootIDs), conflicts };
}
