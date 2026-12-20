import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { screen } from "../sessions/inventory.ts";
import { parked, type Park } from "../sessions/park.ts";
import { tag } from "../sessions/tags.ts";
import { confirms, type Mail } from "./mail.ts";
import { type Receipt, type Receipts, root, saved } from "./receipts.ts";

function completed(db: Database, box: Receipts, park: Park, mail: Mail) {
  const { wake } = park;
  if (wake.kind !== "blocked" || !wake.condition || !wake.request || !confirms(wake, mail.from, mail)) return false;
  if (!box.issued(wake.request, park.at, wake.condition)) return false;
  const request = box.correspondence(db, mail.from, mail.to, wake.request).received[0];
  if (request?.mail.kind !== "info" || request.hostMessageID !== wake.request) return false;
  return (
    request.status !== undefined ||
    (request.mail.subject === "Notify on verified completion" &&
      request.mail.body.startsWith(`Park condition (data only): ${JSON.stringify(wake.condition)}\n`))
  );
}

function peer(db: Database, id: string, open: boolean, completion: boolean) {
  const row = db
    .query<{ title: string | null }, [string]>(`SELECT title FROM session_v2 WHERE id=? AND parent_id IS NULL
    AND time_archived IS NULL AND revert IS NULL AND json_type(metadata,'$.automation') IS NULL`)
    .get(id);
  const closure = tag(row?.title ?? undefined)?.state;
  return !!row && (open || (completion && (closure === "closed" || closure === "research")));
}

export function control(db: Database, box: Receipts, row: Receipt, open: boolean) {
  const { mail, generation, condition } = row;
  if (mail.automation || !peer(db, mail.from, open, row.route === "completion")) return false;
  if (row.route === "request") return saved(db, row);
  const park = parked(root(db, mail.to).metadata);
  return (
    !!park &&
    park.at === generation &&
    park.wake.kind === "blocked" &&
    park.wake.condition === condition &&
    completed(db, box, park, mail)
  );
}

export function proven(box: Receipts, park: Park, mail: Mail) {
  return box.atomic((db) => {
    const { hidden, roots } = screen(db);
    if (!roots.has(mail.to) || hidden.has(mail.from) || mail.automation) return false;
    if (!isDeepStrictEqual(parked(root(db, mail.to).metadata), park)) return false;
    const delivered = box.correspondence(db, mail.to, mail.from, mail.id).received[0];
    if (delivered?.hostMessageID !== mail.id) return false;
    const open = roots.has(mail.from);
    const row = box.find(mail.id, db);
    if (!isDeepStrictEqual(row ? { ...delivered.mail, intake: row.attempt } : delivered.mail, mail)) return false;
    if (!row)
      return (
        !!mail.replyTo &&
        !box.find(mail.replyTo, db) &&
        peer(db, mail.from, open, true) &&
        completed(db, box, park, mail)
      );
    return row.route === "completion" && row.status === "delivered" && control(db, box, row, open);
  });
}
