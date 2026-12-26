import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { measure } from "../sessions/context.ts";
import { readStats } from "../sessions/stats.ts";

const HistoryRow = Schema.Struct({
  sessionID: Schema.String,
  agent: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type HistoryRow = typeof HistoryRow.Type;

const LaneHistory = Schema.Struct({
  rows: Schema.Array(HistoryRow),
  sizes: Schema.Record(Schema.String, Schema.Finite),
});
type LaneHistory = typeof LaneHistory.Type;

const timeout = 60_000;
const Reply = Schema.Union([LaneHistory, Schema.Struct({ error: Schema.String })]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));
const decodeRows = Schema.decodeUnknownSync(Schema.Array(HistoryRow));

const query = `
  SELECT DISTINCT m.session_id AS sessionID, json_extract(m.data, '$.agent') AS agent,
    json_extract(m.data, '$.model.id') AS model
  FROM session_v2 s JOIN session_message m ON m.session_id = s.id
  WHERE (s.parent_id = ?1 OR s.id = ?1) AND m.type = 'assistant'`;

function snapshot(store: string, parentID: string, sizeIDs: readonly string[]): LaneHistory {
  const rows = opened(store, (db) => db.query<HistoryRow, [string]>(query).all(parentID));
  const sizes = sizeIDs.length ? Object.entries(measure(store, sizeIDs)) : [];
  return { rows, sizes: Object.fromEntries(sizes.map(([id, { tokens }]) => [id, tokens])) };
}

export const readHistory = (
  store: string,
  parentID: string,
  sizeIDs: readonly string[],
  signal: AbortSignal = new AbortController().signal,
) =>
  readStats<LaneHistory>(store, signal, {
    name: "lane history",
    url: import.meta.url,
    timeout,
    args: [parentID, ...sizeIDs],
    decode,
  });

/**
 * History that is still true when it returns: the worker can take seconds, and a builder can start or switch models
 * meanwhile. The host stamps both `time_updated` columns whenever it sets a message's model.
 */
export async function freshHistory(store: string, parentID: string, signal?: AbortSignal) {
  const since = Date.now() - timeout;
  const { rows } = await readHistory(store, parentID, [], signal);
  const changed = opened(store, (db) =>
    db.query(`${query} AND s.time_updated >= ?2 AND m.time_updated >= ?2`).all(parentID, since),
  );
  return [...rows, ...decodeRows(changed)];
}

if (import.meta.main) {
  try {
    const [, , file, , parentID, ...sizeIDs] = process.argv;
    if (!file || !parentID) throw new Error("usage: history.ts <opencode.db> '' <parentID> [sessionID...]");
    process.stdout.write(JSON.stringify(snapshot(file, parentID, sizeIDs)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
