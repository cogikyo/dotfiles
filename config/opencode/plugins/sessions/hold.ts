import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { parked, type Park } from "./park.ts";

type Root = { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> | null };
export type Bar = "parked" | "held";

const Hold = Schema.Struct({ by: Schema.String, seq: Schema.Int });
const recorded = Schema.is(Hold);

const automation = "msg_aut_";
const origins = ["automation", "source", "replay", "origin", "sessionOrigin"];
export const humanInput = (column: "data" | "payload", client?: "lab") =>
  `type = 'user' AND id NOT GLOB '${automation}*' AND ${origins
    .map((key) =>
      key === "origin" && client
        ? `(json_type(${column}, '$.metadata.origin') IS NULL OR ${column} ->> '$.metadata.origin' = '${client}')`
        : `json_type(${column}, '$.metadata.${key}') IS NULL`,
    )
    .join(" AND ")}`;

export function humanUser(id: string, metadata?: Record<string, unknown>) {
  return !id.startsWith(automation) && !origins.some((key) => Object.hasOwn(metadata ?? {}, key));
}

const release = `
    (${humanInput("data")})
    OR (type = 'synthetic' AND CASE data ->> '$.metadata.source'
      WHEN 'question' THEN data ->> '$.metadata.state' = 'answered'
        AND coalesce(data ->> '$.metadata.by', 'user') = 'user'
      WHEN 'workflow' THEN data ->> '$.metadata.state' = 'approved'
      WHEN 'publish' THEN data ->> '$.metadata.state' = 'answered' AND EXISTS (
        SELECT 1 FROM json_each(data, '$.metadata.decisions') WHERE value IN ('approved', 'changes'))
      WHEN 'park' THEN data ->> '$.metadata.state' = 'continued'
    END)`;

const released = `SELECT 1 FROM session_message WHERE session_id = ?1 AND seq > ?2 AND (${release}) LIMIT 1`;

const incoming = `
  WITH pending AS (
    SELECT id, type, payload AS data, delivery, enqueued_seq AS seq FROM session_inbox WHERE session_id = ?1
  ), next AS (
    SELECT * FROM pending p WHERE delivery = 'steer' AND NOT EXISTS (
      SELECT 1 FROM pending WHERE delivery = 'steer' AND type IN ('move', 'compaction') AND seq < p.seq)
    UNION ALL
    SELECT * FROM pending WHERE seq = (SELECT min(seq) FROM pending)
      AND NOT EXISTS (SELECT 1 FROM pending WHERE delivery = 'steer')
  ) SELECT 1 FROM next WHERE (type = 'user' OR ?2 = 'held') AND (${release})`;

export const releasing = (file: string, id: string, bar: Bar) =>
  opened(file, (db) => !!db.query(incoming).get(id, bar));

const deliberate = (park: Park | undefined): park is Park => park !== undefined && park.wake.kind !== "wait";
const freezes = (park: Park | undefined) => deliberate(park) && !park.resume;

export const hold = (park: Park, by: string, seq: number): Readonly<Record<string, typeof Hold.Type>> =>
  freezes(park) ? { parkHold: { by, seq } } : {};

export const owns = (id: string, record: unknown): record is typeof Hold.Type => recorded(record) && record.by === id;

export function holds(db: Database, { id, metadata }: Root) {
  const record = metadata?.parkHold;
  return owns(id, record) && !db.query(released).get(id, record.seq);
}

export function frozen(file: string, root: Root) {
  if (freezes(parked(root.metadata))) return true;
  return owns(root.id, root.metadata?.parkHold) && opened(file, (db) => holds(db, root));
}

export function barred(file: string, root: Root): Bar | undefined {
  if (deliberate(parked(root.metadata))) return "parked";
  return frozen(file, root) ? "held" : undefined;
}
