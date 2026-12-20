import type { Receipts, Row } from "./receipts.ts";
import type { Database } from "bun:sqlite";
import type { Ledger } from "./mail.ts";
import { advance, bounded, type Cutover, historyLimit, opened, recent } from "./store.ts";

export function capture(box: Receipts, db: Database, root: string) {
  if (box.db.query("SELECT 1 FROM cutover WHERE host=? AND root=?").get(box.host, root)) return;
  const { through } = db
    .query<{ through: number }, [string]>(
      "SELECT coalesce(max(seq),-1) AS through FROM session_message WHERE session_id=?",
    )
    .get(root)!;
  const carried = bounded(
    db
      .query<{ id: string }, [string]>(`SELECT id FROM session_inbox WHERE session_id=? AND type='synthetic'
    AND payload ->> '$.metadata.source'='mail' AND json_type(payload,'$.metadata.intake') IS NULL LIMIT ${historyLimit + 1}`)
      .all(root),
  );
  box.db.run("INSERT INTO cutover(host,root,through,carried) VALUES(?,?,?,?)", [
    box.host,
    root,
    through,
    JSON.stringify(carried.map((row) => row.id)),
  ]);
}

export function previous(box: Receipts, db: Database, id: string, persist: boolean) {
  const start = box.db
    .query<Cutover, [string, string]>("SELECT through,carried FROM cutover WHERE host=? AND root=?")
    .get(box.host, id);
  if (!start) return { cutover: null, changed: false };
  const cursor =
    box.db
      .query<Cutover, [string, string]>("SELECT through,carried FROM trail WHERE host=? AND root=?")
      .get(box.host, id) ?? start;
  const next = advance(db, id, cursor);
  if (next?.behind) box.backlog.add(id);
  if (next && persist)
    box.db.run("INSERT OR REPLACE INTO trail(host,root,through,carried) VALUES(?,?,?,?)", [
      box.host,
      id,
      next.through,
      next.carried,
    ]);
  const cutover = { through: start.through, carried: (next ?? cursor).carried, behind: next?.behind };
  return { cutover, changed: !!next };
}

const window = `
  WITH incoming AS (SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 ORDER BY seq DESC LIMIT ${recent}),
  outgoing AS (SELECT seq FROM receipt WHERE host=?1 AND sender=?2 ORDER BY seq DESC LIMIT ${recent}),
  chosen AS (
    SELECT seq FROM incoming UNION SELECT seq FROM outgoing
    UNION SELECT seq FROM receipt WHERE host=?1 AND sender=?2 AND status NOT IN ('delivered','abandoned')
    UNION SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 AND status NOT IN ('delivered','abandoned')
    UNION SELECT seq FROM receipt WHERE host=?1 AND sender=?2 AND (owed=1 OR unseen=1)
    UNION SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 AND (owed=1 OR unseen=1)
    UNION SELECT seq FROM receipt WHERE host=?1 AND sender=?2 AND id=?3
    UNION SELECT max(seq) FROM receipt WHERE ?3 IS NOT NULL AND host=?1 AND sender=?2 AND status<>'abandoned' GROUP BY recipient
    UNION SELECT (SELECT seq FROM receipt WHERE host=?1 AND sender=value ->> '$.to' AND recipient=value ->> '$.from'
      AND json_extract(mail,'$.replyTo')=value ->> '$.id' LIMIT 1) FROM json_each(?4)
  ),
  disposition AS (
    SELECT (SELECT seq FROM receipt a WHERE a.host=?1 AND a.sender=q.recipient AND a.recipient=q.sender
      AND json_extract(a.mail,'$.replyTo')=q.id LIMIT 1) AS seq
    FROM receipt q WHERE q.seq IN chosen AND q.owed=0 AND q.mail ->> '$.kind'='ask'
  )
  SELECT * FROM receipt WHERE seq IN (SELECT seq FROM chosen UNION SELECT seq FROM disposition)
    AND status<>'abandoned' ORDER BY seq LIMIT ${historyLimit + 1}`;

export function windowed(box: Receipts, id: string, old: Ledger, handoff?: string) {
  const asks = [...old.received, ...old.sent]
    .filter(({ mail }) => mail.kind === "ask")
    .map(({ mail }) => ({ from: mail.from, to: mail.to, id: mail.id }));
  return bounded(
    box.db
      .query<Row, [string, string, string | null, string]>(window)
      .all(box.host, id, handoff ?? null, JSON.stringify(asks)),
  );
}

type Entry = {
  id: string;
  seq: number;
  receipt: string | null;
  attempt: string | null;
  token: string | null;
  repeat: string | null;
  original: string | null;
};
const batch = `
  SELECT id,seq,data ->> '$.metadata.id' AS receipt,data ->> '$.metadata.intake' AS attempt,
    data ->> '$.metadata.receipt' AS repeat,data ->> '$.metadata.original' AS original,data ->> '$.metadata.attempt' AS token
  FROM session_message WHERE session_id=? AND type='synthetic' AND seq>? ORDER BY seq LIMIT 256`;

export function audit(box: Receipts, id: string) {
  const { db, host } = box;
  const cursor = db
    .query<{ through: number }, [string, string]>("SELECT through FROM audit WHERE host=? AND root=?")
    .get(host, id);
  if (!cursor) return false;
  const rows = opened(host, (transcript) => transcript.query<Entry, [string, number]>(batch).all(id, cursor.through));
  if (!rows.length) return false;
  if (rows.length === 256) box.backlog.add(id);
  return box.atomic((transcript) => {
    let changed = false;
    if (rows.some((row) => row.repeat || row.original || row.token)) {
      const pending = box
        .incoming(id, Number.MAX_SAFE_INTEGER)
        .filter((row) => row.status === "delivered" && row.repeat && !row.repeatID);
      if (pending.length) changed = box.reconcile(transcript, pending);
    }
    for (const row of rows) {
      if (!row.receipt && !row.attempt && !row.repeat && !row.original && !row.token) continue;
      const result = db.run(
        `UPDATE receipt SET status='ambiguous', unseen=0,late=0
        WHERE seq IN (
          SELECT seq FROM receipt WHERE host=?1 AND id=?3 AND hostID<>?5
          UNION SELECT seq FROM receipt WHERE host=?1 AND attempt=?4 AND hostID<>?5
          UNION SELECT seq FROM receipt WHERE host=?1 AND id=?6 AND repeatID IS NOT ?5
          UNION SELECT seq FROM receipt WHERE host=?1 AND hostID=?7 AND repeatID IS NOT ?5
          UNION SELECT seq FROM receipt WHERE host=?1 AND repeat=?8 AND repeatID IS NOT ?5
        ) AND recipient=?2 AND status='delivered'`,
        [host, id, row.receipt, row.attempt, row.id, row.repeat, row.original, row.token],
      );
      if (result.changes) changed = true;
    }
    db.run("UPDATE audit SET through=max(through,?) WHERE host=? AND root=?", [rows.at(-1)!.seq, host, id]);
    return changed;
  });
}
