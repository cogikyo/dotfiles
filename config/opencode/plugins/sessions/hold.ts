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

export const reply = (client?: "lab") =>
  `(${humanInput("data", client)} AND json_type(data, '$.metadata.parkMenu') IS NOT 'true')`;

const released = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND seq > ?2 AND (
    ${reply()}
    OR (type = 'synthetic' AND CASE data ->> '$.metadata.source'
      WHEN 'question' THEN data ->> '$.metadata.state' = 'answered'
        AND coalesce(data ->> '$.metadata.by', 'user') = 'user'
      WHEN 'workflow' THEN data ->> '$.metadata.state' = 'approved'
      WHEN 'publish' THEN data ->> '$.metadata.state' = 'answered' AND EXISTS (
        SELECT 1 FROM json_each(data, '$.metadata.decisions') WHERE value IN ('approved', 'changes'))
      WHEN 'park' THEN data ->> '$.metadata.state' = 'continued'
    END))
  LIMIT 1`;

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

const Stop = Schema.Struct({
  by: Schema.String,
  at: Schema.Finite,
  seq: Schema.Int,
  form: Schema.String,
  queued: Schema.Array(Schema.String),
});
const stopping = Schema.is(Stop);

const moment = `
  SELECT (SELECT seq FROM event_sequence WHERE aggregate_id = ?1) AS seq,
    (SELECT json_group_array(id) FROM session_inbox WHERE session_id = ?1) AS queued`;

export function halt(file: string, id: string, form: string): { readonly workflowStop: typeof Stop.Type } {
  const now = opened(file, (db) => db.query<{ seq: number; queued: string }, [string]>(moment).get(id));
  return { workflowStop: { by: id, at: Date.now(), seq: now!.seq, form, queued: JSON.parse(now!.queued) } };
}

const top = `
  WITH RECURSIVE up(id, parent, metadata) AS (
    SELECT id, parent_id, metadata FROM session_v2 WHERE id = ?
    UNION SELECT s.id, s.parent_id, s.metadata FROM up JOIN session_v2 s ON s.id = up.parent
  )
  SELECT id, metadata FROM up WHERE parent IS NULL`;

const freed = `
  WITH input AS (
    SELECT id, session_id, type, seq, data FROM session_message
    UNION ALL SELECT id, session_id, type, enqueued_seq, payload FROM session_inbox
  ), later AS (
    SELECT * FROM input
    WHERE id NOT IN (SELECT value FROM json_each(?3)) AND coalesce(data ->> '$.metadata.at', ?4) >= ?4
  )
  ${released.replace("FROM session_message", "FROM later")}`;

export function stopped({ id, metadata }: Root) {
  const stop = metadata?.workflowStop;
  return stopping(stop) && stop.by === id ? stop : undefined;
}

export function halts(db: Database, { id, metadata }: Root) {
  const stop = stopped({ id, metadata });
  if (!stop) return;
  return db.query(freed).get(id, stop.seq, JSON.stringify(stop.queued), stop.at) ? undefined : stop;
}

export function halted(db: Database, sessionID: string, pick?: { id: string; seq: number }) {
  const root = db.query<{ id: string; metadata: string | null }, [string]>(top).get(sessionID);
  if (!root?.metadata) return;
  const session = { id: root.id, metadata: JSON.parse(root.metadata) };
  const stop = pick && stopped(session);
  if (stop && (stop.seq >= pick.seq || stop.queued.includes(pick.id))) return stop;
  return halts(db, session);
}

const below = `
  WITH RECURSIVE tree(id, depth) AS (
    SELECT id, 1 FROM session_v2 WHERE parent_id = ?1
    UNION ALL SELECT s.id, depth + 1 FROM tree JOIN session_v2 s ON s.parent_id = tree.id
  )
  SELECT id FROM tree ORDER BY depth DESC`;

export const agents = (file: string, root: string) =>
  opened(file, (db) => db.query<{ id: string }, [string]>(below).all(root)).map(({ id }) => id);

export function barred(file: string, root: Root): Bar | undefined {
  if (deliberate(parked(root.metadata))) return "parked";
  return frozen(file, root) ? "held" : undefined;
}
