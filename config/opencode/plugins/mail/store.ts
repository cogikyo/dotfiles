import { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { content } from "../sessions/query.ts";
import { type Ledger, type Letter, mailable, read, source } from "./mail.ts";
import type { Receipts } from "./receipts.ts";

const data = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "opencode");
const releases = new Set(["latest", "dev", "beta", "next", "prod"]);
export const historyLimit = 8192;
export const recent = 128;
const transcriptLimit = 65536;

export function mailbox(file: string) {
  return `${realpathSync(file)}.mail.db`;
}

/** Batched letters share one transcript row, so a mail ID isn't always the ID of the message that holds it. */
export function landed(id: string, file: string) {
  if (!existsSync(mailbox(file))) return id;
  const row = opened(mailbox(file), (db) =>
    db
      .query<{ host: string }, [string]>(
        "SELECT hostID AS host FROM receipt WHERE id=? AND status='delivered' AND hostID IS NOT NULL",
      )
      .get(id),
  );
  return row?.host ?? id;
}

export function bounded<T>(rows: T[]) {
  if (rows.length > historyLimit) throw new Error("mail: history exceeds the safe read limit");
  return rows;
}

/** Mirrors packages/cli/src/database-path.ts so mail reads the host's selected database. */
export function located(channel: string) {
  const unsplit = ["1", "true"].includes(process.env.OPENCODE_DISABLE_CHANNEL_DB ?? "");
  const name =
    process.env.OPENCODE_DB ??
    (releases.has(channel) || unsplit ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/gu, "-")}.db`);
  return name === ":memory:" ? name : path.resolve(data, name);
}

export function opened<T>(file: string, run: (db: Database) => T) {
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    return run(db);
  } finally {
    db.close();
  }
}

// Query host tables so unanswered asks do not depend on the TUI's loaded history window.
const inboxRows = `
  FROM session_inbox
  WHERE session_id = ?1 AND type = 'synthetic' AND json_extract(payload, '$.metadata.source') = ?2
    AND json_extract(payload, '$.metadata.to') = ?1`;

const pending = `
  SELECT json_extract(payload, '$.metadata') AS meta, 1 AS parked, NULL AS delivered ${inboxRows}
    AND json_extract(payload, '$.metadata.id') = id AND json_type(payload, '$.metadata.intake') IS NULL`;

const prefix = (type: string) => `
  SELECT rowid FROM session_message WHERE session_id=?1 AND type='${type}' AND seq<=?3
  UNION SELECT m.rowid FROM json_each(?5) ids CROSS JOIN session_message m ON m.id=ids.value
    WHERE m.session_id=?1 AND m.type='${type}'`;

const received = (messages: string) => `
  SELECT id AS entry, json_extract(data, '$.metadata') AS meta, 0 AS parked, time_created AS delivered FROM session_message
  WHERE rowid IN (${messages}) AND json_extract(data, '$.metadata.source') = ?2
    AND json_extract(data, '$.metadata.id') = id AND json_type(data, '$.metadata.intake') IS NULL
    AND json_extract(data, '$.metadata.to') = ?1
    AND EXISTS (SELECT 1 FROM session_v2 WHERE id = json_extract(data, '$.metadata.from'))`;

const sent = (messages: string) => `
  WITH selected AS (${messages}), calls AS (
    SELECT message.id AS entry, json_extract(part.value, '$.state.metadata') AS meta FROM session_message message, json_each(message.data, '$.content') part
    WHERE message.rowid IN selected AND instr(message.data, '"name":"' || ?2 || '"') > 0
      AND json_type(message.data, '$.content') = 'array'
      AND json_extract(part.value, '$.type') = 'tool' AND json_extract(part.value, '$.name') = ?2
      AND json_extract(part.value, '$.state.status') = 'completed'
    UNION ALL
    SELECT m.id, json_extract(p.data, '$.state.metadata') FROM session_message m CROSS JOIN session_part p ON p.message_id=m.id
    WHERE m.rowid IN selected AND p.session_id = ?1 AND p.type = 'tool' AND instr(p.data, '"name":"' || ?2 || '"') > 0
      AND json_extract(p.data, '$.name') = ?2 AND json_extract(p.data, '$.state.status') = 'completed'
  )
  SELECT entry, meta, EXISTS (SELECT 1 FROM session_inbox WHERE id = json_extract(meta, '$.id')
    AND session_id = meta ->> '$.to' AND json_type(payload, '$.metadata.intake') IS NULL) AS parked FROM calls
  WHERE json_extract(meta, '$.from') = ?1
    AND EXISTS (SELECT 1 FROM session_v2 WHERE id = json_extract(meta, '$.to'))
    AND (parked OR EXISTS (SELECT 1 FROM session_message WHERE id = json_extract(meta, '$.id')
      AND session_id = meta ->> '$.to' AND type = 'synthetic' AND json_type(data, '$.metadata.intake') IS NULL))`;

// The host treats dismissal or decline as shutdown and keeps the claim; it must release these claims upstream.
const dismissed = `
  EXISTS (SELECT 1 FROM session_message tail
    WHERE tail.session_id = session.id
      AND tail.seq = (SELECT max(seq) FROM session_message WHERE session_id = session.id)
      AND tail.type = 'assistant' AND json_extract(tail.data, '$.error.type') = 'aborted'
      AND session.time_busy <= json_extract(tail.data, '$.time.created')
      AND EXISTS (SELECT 1 FROM json_each(${content("tail")}) part
        WHERE json_extract(part.value, '$.state.error.type') = 'aborted'
          AND json_extract(part.value, '$.state.error.message')
            IN ('The user dismissed this question', 'The user declined this tool call')))`;

const peers = "SELECT id, parent_id AS parentID, title FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))";

type Session = { id: string; parentID: string | null; title: string | null };

export type Place = { directory: string; workspaceID: string | null; created: number };

const placed = "SELECT directory, workspace_id AS workspaceID, time_created AS created FROM session_v2 WHERE id = ?1";

export const exists = (db: Database, id: string) => !!db.query("SELECT 1 FROM session_v2 WHERE id=?").get(id);

type Row = { meta: string | null; parked: number; delivered?: number | null };

const letters = (rows: Row[]): Letter[] =>
  rows.flatMap((row) => {
    const mail = row.meta ? read(JSON.parse(row.meta)) : undefined;
    return mail
      ? [{ mail, parked: row.parked === 1, ...(typeof row.delivered === "number" ? { delivered: row.delivered } : {}) }]
      : [];
  });

export type Cutover = { through: number; carried: string; behind?: boolean };

const boundary = (order: "ASC" | "DESC") => `
  SELECT m.seq FROM session_message m LEFT JOIN session_part p ON p.message_id=m.id
  WHERE m.session_id=? AND m.seq>? ORDER BY m.seq ${order} LIMIT 1 OFFSET ${transcriptLimit}`;
const tail = (type: string) => `
  SELECT rowid FROM session_message WHERE session_id=?1 AND type='${type}' AND seq>?3 AND seq<=?4`;

export function advance(db: Database, id: string, cursor: Cutover) {
  const latest = db
    .query<{ seq: number; writing: number }, [string]>(`SELECT seq,
      type='assistant' AND data ->> '$.time.completed' IS NULL AS writing
      FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 1`)
    .get(id);
  if (!latest || latest.seq <= cursor.through) return;
  const edge = (order: "ASC" | "DESC") =>
    db.query<{ seq: number }, [string, number]>(boundary(order)).get(id, cursor.through);
  const gap = edge("ASC");
  const end = gap && edge("DESC")!.seq >= gap.seq ? gap.seq - 1 : latest.seq;
  if (end <= cursor.through) throw new Error("mail: legacy transcript exceeds the safe read limit");
  const carried = new Set<string>(JSON.parse(cursor.carried));
  const size = carried.size;
  for (const sql of [received(tail("synthetic")), sent(tail("assistant"))]) {
    const rows = db.query<{ entry: string }, [string, string, number, number]>(`SELECT entry FROM (${sql})`);
    for (const { entry } of rows.iterate(id, source, cursor.through, end)) {
      carried.add(entry);
      if (carried.size > transcriptLimit) throw new Error("mail: legacy transcript exceeds the safe read limit");
    }
  }
  const behind = end < latest.seq;
  const through = !behind && latest.writing ? end - 1 : end;
  if (through === cursor.through && carried.size === size) return;
  return { through, carried: JSON.stringify([...carried]), behind };
}

const legacy = (sql: string) => `
  WITH ranked AS (
    SELECT *, row_number() OVER (ORDER BY meta ->> '$.sent' DESC) AS rank,
      row_number() OVER (PARTITION BY meta ->> '$.to' ORDER BY meta ->> '$.sent' DESC) AS peer
    FROM (${sql})
  )
  SELECT * FROM ranked WHERE parked OR rank<=${recent} OR peer=1 OR meta ->> '$.kind'='ask'
    OR meta ->> '$.replyTo' IS NOT NULL OR meta ->> '$.id'=?4
  LIMIT ${historyLimit + 1}`;

export function rollbackReplies(db: Database, id: string, cutover: Cutover | null, ask: string) {
  if (!cutover || (!cutover.behind && cutover.carried === "[]")) return [];
  const after = history(id, db, { ...cutover, through: -1 });
  return after.sent.filter(({ mail }) => mail.replyTo === ask);
}

export function history(sessionID: string, db: Database, cutover?: Cutover | null, handoff?: string): Ledger {
  if (cutover?.behind) throw new Error("mail: checking legacy history; retry after the next sweep");
  const through = cutover?.through ?? Number.MAX_SAFE_INTEGER;
  const args = [sessionID, source, through, handoff ?? null, cutover?.carried ?? "[]"] as const;
  const over = db.query(
    `SELECT 1 FROM session_message WHERE session_id=? AND type=? AND seq<=? LIMIT 1 OFFSET ${transcriptLimit}`,
  );
  if (
    over.get(sessionID, "synthetic", through) ||
    over.get(sessionID, "assistant", through) ||
    db
      .query(`SELECT 1 FROM session_message m CROSS JOIN session_part p ON p.message_id=m.id
      WHERE m.rowid IN (${prefix("assistant")}) LIMIT 1 OFFSET ${transcriptLimit}`)
      .get(...args)
  )
    throw new Error("mail: legacy transcript exceeds the safe read limit");
  const inbound = letters(
    bounded(
      db
        .query<Row, [string, string, number, string | null, string]>(
          legacy(`SELECT meta, parked, delivered FROM (${received(prefix("synthetic"))}) UNION ALL ${pending}`),
        )
        .all(...args),
    ),
  );
  const outbound = letters(
    bounded(
      db.query<Row, [string, string, number, string | null, string]>(legacy(sent(prefix("assistant")))).all(...args),
    ),
  );
  const ids = [...new Set([...inbound.map(({ mail }) => mail.from), ...outbound.map(({ mail }) => mail.to)])];
  const found = db.query<Session, [string]>(peers).all(JSON.stringify(ids));
  const reachable = new Set(found.filter(mailable).map((session) => session.id));
  return { received: inbound, sent: outbound, unreachable: ids.filter((id) => !reachable.has(id)) };
}

export const waiting = (db: Database, id: string) =>
  letters(bounded(db.query<Row, [string, string]>(`${pending} LIMIT ${historyLimit + 1}`).all(id, source)));

export function verifyInbox(db: Database, id: string, hidden: ReadonlySet<string>, items: Letter[]) {
  db.query("SELECT id,session_id,type,seq,time_created,data FROM session_message LIMIT 0").get();
  const ids = new Set(items.map(({ mail }) => mail.id));
  if (ids.size !== items.length) throw new Error("mail: duplicate receipt");
  const queued = db.query<{ id: string; sender: string }, [string, string]>(
    `SELECT id,payload ->> '$.metadata.from' AS sender ${inboxRows}
      AND payload ->> '$.metadata.intake' IS NOT 'workflow' LIMIT ${historyLimit + 1}`,
  );
  for (const row of bounded(queued.all(id, source))) {
    if (!hidden.has(row.sender) && !ids.has(row.id)) throw new Error("mail: incomplete inbox");
  }
}

declare global {
  var mailStores: Map<string, Set<Receipts>> | undefined;
}
const stores = (globalThis.mailStores ??= new Map());

export function attach(box: Receipts) {
  const group = stores.get(box.host) ?? new Set<Receipts>();
  stores.set(box.host, group);
  group.add(box);
  return () => {
    group.delete(box);
    if (!group.size) stores.delete(box.host);
  };
}

export function current(file: string): Receipts | undefined {
  return stores.get(realpathSync(file))?.values().next().value;
}

export function ledger(sessionID: string, file: string): Ledger {
  const box = current(file);
  if (box) return box.ledger(sessionID);
  if (existsSync(mailbox(file))) throw new Error("mail: inbox unavailable");
  return opened(file, (db) => history(sessionID, db));
}

export const place = (id: string, file: string) =>
  opened(file, (db) => db.query<Place, [string]>(placed).get(id) ?? undefined);

const claim = `
  SELECT session.time_suspended IS NOT NULL AND NOT ${dismissed} AS held FROM session_v2 session WHERE session.id = ?1`;

export const held = (sessionID: string, file: string) =>
  opened(file, (db) => db.query<{ held: number }, [string]>(claim).get(sessionID)?.held === 1);
