import { screen } from "../sessions/inventory.ts";
import { conflict, type Forms } from "./advice.ts";
import { unread } from "./mail.ts";
import type { Receipts } from "./receipts.ts";
import { caps, type Status } from "./rpc.ts";
import { waiting } from "./store.ts";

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
        const old = waiting(db, sessionID).filter((letter) => !hidden.has(letter.mail.from));
        const items = [...old, ...box.unread(db, sessionID, hidden)].filter(unread);
        if (items.length > caps.unread) throw new Error("mail: unread limit exceeded");
        return { sessionID, unread: items.length, urgent: items.filter((item) => item.mail.urgent).length };
      });
  });
}

export function parked(box: Receipts) {
  return counts(box)
    .filter((row) => row.unread)
    .map((row) => row.sessionID);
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
