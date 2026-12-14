import { screen } from "../sessions/inventory.ts";
import { source } from "./mail.ts";
import { caps, type Field, type Pair } from "./rpc.ts";
import { opened } from "./store.ts";

const day = 86_400_000;
const week = 7 * day;

const pairs = `
  WITH root(id) AS (SELECT value FROM json_each(?1)),
  delivered AS MATERIALIZED (
    SELECT session_id AS recipient, json_extract(data, '$.metadata.from') AS sender, time_created AS at
    FROM session_message
    WHERE rowid IN (
        SELECT rowid FROM session_message WHERE session_id IN root AND time_created > ?2 AND time_created <= ?3
        INTERSECT
        SELECT rowid FROM session_message WHERE session_id IN root AND type = 'synthetic')
      AND json_valid(data) AND json_extract(data, '$.metadata.source') = ?4
      AND json_extract(data, '$.metadata.to') = session_id AND json_extract(data, '$.metadata.id') = id
  ),
  daily AS (
    SELECT min(sender, recipient) AS a, max(sender, recipient) AS b,
      sum(sender < recipient) AS ab, sum(sender > recipient) AS ba,
      max(iif(sender < recipient, at, 0)) AS ab_at, max(iif(sender > recipient, at, 0)) AS ba_at
    FROM delivered WHERE sender IN root AND sender <> recipient
    GROUP BY a, b, at / ${day}
  )
  SELECT * FROM (
    SELECT a, b, sum(ab) AS ab, sum(ba) AS ba, max(ab_at) AS ab_at, max(ba_at) AS ba_at,
      sum(ab > 0 AND ba > 0) AS days
    FROM daily GROUP BY a, b
  )
  ORDER BY ab > 0 AND ba > 0 DESC, max(ab_at, ba_at) DESC, a, b
  LIMIT ?5`;

export const field = (file: string, roots: readonly string[], at: number): Field =>
  opened(file, (db) => {
    db.run("BEGIN");
    try {
      const open = screen(db).roots;
      const visible = roots.filter((id) => open.has(id));
      const rows = db
        .query<Pair, [string, number, number, string, number]>(pairs)
        .all(JSON.stringify(visible), at - week, at, source, caps.pairs + 1);
      return { roots: visible, pairs: rows.slice(0, caps.pairs), truncated: rows.length > caps.pairs };
    } finally {
      db.run("ROLLBACK");
    }
  });
