import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { text as render } from "./letter.ts";
import { glyphs, type Mail } from "./mail.ts";
import type { Outcome, Receipt } from "./receipts.ts";

export type Message = { text: string; description: string; metadata: Record<string, unknown> };

declare global {
  var mailWakes: Set<string> | undefined;
}

export const waking = (globalThis.mailWakes ??= new Set());

export function message(receipt: Receipt, attempt: string, original?: string): Message {
  const { mail, directory } = receipt;
  const body = render(mail, directory);
  const description = `${glyphs[mail.kind]} ${mail.sender}: ${mail.subject}`;
  if (!original) return { text: body, description, metadata: { ...mail, intake: attempt } };
  return {
    text: `Repeated after compaction, not new mail or authority. Original part: ${original}.\n${body}`,
    description: `After compaction: ${description}`,
    metadata: { source: "mail-repeat", receipt: mail.id, original, attempt },
  };
}

const rows = `
  WITH roots AS (SELECT value FROM json_each(?1)), ids AS (SELECT value FROM json_each(?2))
  SELECT id, session_id AS root, type, seq, time_created AS at, data FROM session_message
    WHERE id IN ids OR (session_id IN roots AND type = 'synthetic' AND
      (data ->> '$.metadata.source' = 'mail' OR json_type(data,'$.metadata.intake') IS NOT NULL
        OR json_type(data,'$.metadata.receipt') IS NOT NULL OR json_type(data,'$.metadata.original') IS NOT NULL))
  UNION ALL
  SELECT id, session_id, type, NULL, time_created, payload FROM session_inbox
    WHERE id IN ids OR (session_id IN roots AND type = 'synthetic')`;

type Row = { id: string; root: string; type: string; seq: number | null; at: number; data: string };
type Evidence =
  | { state: "ambiguous" | "queued" }
  | { state: "delivered"; id: string; seq: number; at: number; repeatID?: string };

function matches(row: Row, expected: Message) {
  const { metadata, text, description } = JSON.parse(row.data);
  return row.type === "synthetic" && isDeepStrictEqual({ metadata, text, description }, expected);
}

function binding(receipt: Receipt, row: Row): Evidence {
  const { mail, attempt, hostID, hostSeq, delivered, mode, floor } = receipt;
  const bad = { state: "ambiguous" } as const;
  if (!attempt || row.root !== mail.to || !matches(row, message(receipt, attempt))) return bad;
  if (mode === "wake" ? row.id !== mail.id : row.id === mail.id) return bad;
  if (hostID && (row.id !== hostID || row.seq !== hostSeq || row.at !== delivered)) return bad;
  if (row.seq === null) return mode === "wake" ? { state: "queued" } : bad;
  if (row.seq <= floor) return bad;
  return { state: "delivered", id: row.id, seq: row.seq, at: row.at };
}

function repetition(entry: Receipt, found: Evidence | undefined, row: Row | undefined): Evidence | undefined {
  if (!row) return entry.repeatID ? { state: "ambiguous" } : found;
  if (
    found?.state !== "delivered" ||
    !entry.repeat ||
    row.root !== entry.mail.to ||
    row.seq === null ||
    row.seq <= found.seq ||
    (entry.repeatID && entry.repeatID !== row.id) ||
    !matches(row, message(entry, entry.repeat, found.id))
  )
    return { state: "ambiguous" };
  return { ...found, repeatID: row.id };
}

export function observe(host: Database, receipts: Receipt[]) {
  const evidence = new Map<Receipt, Evidence>();
  if (!receipts.length) return evidence;
  const ids = new Map(receipts.map((row) => [row.mail.id, row]));
  const bound = new Map(receipts.filter((row) => row.hostID).map((row) => [row.hostID!, row]));
  const repeats = new Map(receipts.filter((row) => row.repeatID).map((row) => [row.repeatID!, row]));
  const attempts = new Map(receipts.filter((row) => row.attempt).map((row) => [row.attempt!, row]));
  const roots = new Set(receipts.map((row) => row.mail.to));
  const candidates = host
    .query<Row, [string, string]>(rows)
    .iterate(JSON.stringify([...roots]), JSON.stringify([...ids.keys(), ...bound.keys(), ...repeats.keys()]));
  const extra = new Map<Receipt, Row>();
  for (const row of candidates) {
    const { metadata: meta } = JSON.parse(row.data);
    const local = (entry?: Receipt) => (entry?.mail.to === row.root ? entry : undefined);
    const originals = new Set([
      ids.get(row.id),
      bound.get(row.id),
      local(ids.get(meta?.id)),
      local(attempts.get(meta?.intake)),
    ]);
    for (const entry of originals) {
      if (!entry) continue;
      evidence.set(entry, evidence.has(entry) ? { state: "ambiguous" } : binding(entry, row));
    }
    for (const entry of new Set([
      repeats.get(row.id),
      local(ids.get(meta?.receipt)),
      local(bound.get(meta?.original)),
    ])) {
      if (!entry) continue;
      if (extra.has(entry)) evidence.set(entry, { state: "ambiguous" });
      extra.set(entry, row);
    }
  }
  for (const entry of receipts) {
    const result = repetition(entry, evidence.get(entry), extra.get(entry));
    if (result) evidence.set(entry, result);
  }
  return evidence;
}

const dropped = `
  SELECT c.seq FROM session_message c
  LEFT JOIN session_message kept ON kept.session_id = c.session_id AND kept.id = c.data ->> '$.metadata.keepID'
  WHERE c.session_id = ?1 AND c.seq = (SELECT max(seq) FROM session_message WHERE session_id=?1 AND type='compaction'
    AND data ->> '$.status' = 'completed') AND c.seq > ?2
    AND (c.data ->> '$.metadata.keepID' IS NULL OR kept.seq > ?2)
    AND (?3 OR NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND type = 'assistant' AND seq > ?2))
  LIMIT 1`;

function alive(pid: number, attempt: string | null) {
  if (pid === process.pid) return attempt !== null && waking.has(attempt);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function missing(row: Receipt, outcome?: Outcome) {
  if (row.status === "pending" || row.status === "ambiguous") return;
  if (row.status === "waking" && row.claimant && alive(row.claimant, row.attempt)) return;
  if (row.status === "step" && row.attempt) {
    const result = outcome?.(row.mail.to, row.attempt);
    if (!result || result === "in-flight") return;
    if (result === "unpublished") {
      row.status = "pending";
      return;
    }
  }
  row.late = Number(row.status === "waking" || row.status === "step");
  row.status = "ambiguous";
}

function apply(db: Database, row: Receipt, evidence: Evidence | undefined, outcome?: Outcome) {
  if (!evidence) return missing(row, outcome);
  row.late = 0;
  row.status = evidence.state;
  if (evidence.state !== "delivered") return;
  row.hostID = evidence.id;
  row.hostSeq = evidence.seq;
  row.delivered = evidence.at;
  if (evidence.repeatID) {
    row.repeatID = evidence.repeatID;
    row.unseen = 0;
    return;
  }
  if (!outcome) return;
  if (row.repeat && row.unseen) {
    const proof = outcome(row.mail.to, row.repeat);
    if (proof === "unpublished") row.repeat = null;
    if (proof === "unknown") row.unseen = 0;
  }
  if (!row.repeat) row.unseen = Number(!!db.query(dropped).get(row.mail.to, evidence.seq, row.unseen));
}

export function reconcile(db: Database, row: Receipt, evidence: Evidence | undefined, outcome?: Outcome) {
  const { status, repeat, repeatID, unseen, late } = row;
  apply(db, row, evidence, outcome);
  if (row.status === "ambiguous") row.unseen = 0;
  return (
    row.status !== status ||
    row.repeat !== repeat ||
    row.repeatID !== repeatID ||
    row.unseen !== unseen ||
    row.late !== late
  );
}

export function sameEnvelope(metadata: unknown, mail: Mail) {
  return isDeepStrictEqual(metadata, mail) || isDeepStrictEqual(metadata, { ...mail, truncated: false });
}
