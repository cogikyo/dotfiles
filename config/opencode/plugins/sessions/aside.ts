import type { Database } from "bun:sqlite";
import { Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { taskRole } from "./roles.ts";

type Row = { source: string | null; state: string | null; decisions: string | null };
type Meta = { id: string; metadata: string | null };

const object = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const holds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyArray(Schema.Literal("hold"))));

const pick = (table: string, seq: string, column: string) =>
  `SELECT * FROM (SELECT ${column} AS payload, ${seq} AS seq FROM ${table}
    WHERE session_id = ?1 AND type = 'synthetic'
      AND ${column} ->> '$.metadata.source' IN ('publish', 'workflow')
    ORDER BY ${seq} DESC LIMIT 1)`;

const latest = `
  SELECT payload ->> '$.metadata.source' AS source,
    payload ->> '$.metadata.state' AS state,
    payload ->> '$.metadata.decisions' AS decisions
  FROM (${pick("session_message", "seq", "data")} UNION ALL ${pick("session_inbox", "enqueued_seq", "payload")})
  ORDER BY seq DESC LIMIT 1`;

const meta = `SELECT id, metadata FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))`;

function declined(row: Row | null) {
  if (!row) return false;
  if (row.source === "workflow") return row.state === "dismissed" || row.state === "delayed";
  if (row.source === "publish")
    return row.state === "answered" && row.decisions !== null && Option.isSome(holds(row.decisions));
  return false;
}

export function reader(db: Database) {
  const query = db.query<Row, [string]>(latest);
  return (id: string) => declined(query.get(id));
}

export const aside = (file: string, ids: readonly string[]): string[] =>
  ids.length
    ? opened(file, (db) => {
        const read = reader(db);
        return db
          .query<Meta, [string]>(meta)
          .all(JSON.stringify(ids))
          .filter((row) => {
            const metadata = row.metadata === null ? null : Option.getOrUndefined(object(row.metadata));
            const role = metadata === undefined ? undefined : taskRole({ id: row.id, metadata });
            return (role === "task" || role === "none") && read(row.id);
          })
          .map((row) => row.id);
      })
    : [];
