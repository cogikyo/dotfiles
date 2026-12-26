import type { Database } from "bun:sqlite";
import { screen } from "../sessions/inventory.ts";
import { active, kind, roles } from "../sessions/roles.ts";
import { retag } from "../sessions/tags.ts";
import type { Idle } from "./judge.ts";
import { flat } from "./mail.ts";
import type { Receipts } from "./receipts.ts";

const replies = `
  SELECT coalesce(
    (SELECT p.data ->> '$.text' FROM session_part p WHERE p.message_id=m.id AND p.type='text'
      AND p.data ->> '$.text'<>'' ORDER BY p.ordinal DESC LIMIT 1),
    (SELECT c.value ->> '$.text' FROM json_each(m.data,'$.content') c WHERE c.value ->> '$.type'='text'
      AND c.value ->> '$.text'<>'' ORDER BY c.key DESC LIMIT 1)) AS text
  FROM session_message m WHERE m.session_id=? AND m.type='assistant' ORDER BY m.seq DESC LIMIT 32`;

const letters = `
  SELECT id, recipient FROM receipt
  WHERE host=? AND sender=? AND recipient<>sender AND status<>'abandoned' ORDER BY seq DESC LIMIT 8`;

function spoken(db: Database, id: string) {
  for (const { text } of db.query<{ text: string | null }, [string]>(replies).iterate(id)) if (text) return text;
  return "";
}

function outgoing(box: Receipts, db: Database, id: string) {
  const rows = box.db.query<{ id: string; recipient: string }, [string, string]>(letters).all(box.host, id);
  const { hidden } = screen(db, new Set(rows.map(({ recipient }) => recipient)));
  return rows.flatMap((row) => {
    const mail = hidden.has(row.recipient) ? undefined : box.find(row.id, db)?.mail;
    return mail?.body ? [mail] : [];
  });
}

export function recall(box: Receipts, db: Database, id: string): Idle {
  const row = db
    .query<{ title: string | null; metadata: string | null }, [string]>(
      "SELECT title, metadata FROM session_v2 WHERE id=?",
    )
    .get(id)!;
  const title = row.title ?? "";
  const assignment = active({ id, title, metadata: JSON.parse(row.metadata ?? "{}"), time: {} });
  return {
    title: flat(retag(title, { flags: [] })),
    role: assignment ? roles[kind(assignment)].label : "none",
    reply: spoken(db, id),
    sent: outgoing(box, db, id),
  };
}
