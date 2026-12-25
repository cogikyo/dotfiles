import type { Database } from "bun:sqlite";
import { opened } from "../mail/store.ts";
import { screen } from "./inventory.ts";
import { filtered, type Stop } from "./rpc.ts";

type Root = { created: number; forked: number; edge: number | null };
type Period = { first: string; since: number; returned: number };

const root = `
  SELECT time_created AS created, fork_session_id IS NOT NULL AS forked,
    CASE WHEN json_extract(revert, '$.messageID') IS NULL THEN 9223372036854775807
      ELSE (SELECT seq FROM session_message WHERE session_id = ?1 AND id = json_extract(revert, '$.messageID'))
    END AS edge
  FROM session_v2 WHERE id = ?1 AND coalesce(agent, 'collab') = 'collab'
    AND iif(json_valid(metadata), json_type(metadata, '$.automation') IS NULL, 1)`;

const period = `
  WITH acknowledged AS (
    SELECT coalesce((SELECT seq FROM session_message
    WHERE session_id = ?1 AND seq < ?3 AND type = 'user' AND id NOT GLOB 'msg_aut_*'
      AND json_type(data, '$.metadata.automation') IS NULL AND json_type(data, '$.metadata.source') IS NULL
      AND json_type(data, '$.metadata.replay') IS NULL AND json_type(data, '$.metadata.origin') IS NULL
    ORDER BY seq DESC LIMIT 1), -1) AS seq
  ), first AS (
    SELECT m.id, m.seq, m.time_created FROM session_message m
    WHERE m.session_id = ?1 AND unlikely(m.type = 'idle') AND m.seq > (SELECT seq FROM acknowledged) AND m.seq < ?3
      AND m.time_created >= ?4 AND json_extract(m.data, '$.error.type') = ?2
    ORDER BY m.seq LIMIT 1
  )
  SELECT first.id AS first, first.time_created AS since, (
    SELECT count(DISTINCT child.id) FROM session_message m
    JOIN session_v2 child ON child.id = json_extract(m.data, '$.metadata.childID') AND child.parent_id = ?1
    WHERE m.session_id = ?1 AND m.type = 'synthetic' AND m.seq > first.seq AND m.seq < ?3 AND m.time_created >= ?4
      AND json_extract(m.data, '$.metadata.source') = 'subagent' AND json_extract(m.data, '$.metadata.state') = 'completed'
  ) AS returned
  FROM first`;

const idle = `
  SELECT seq FROM session_message
  WHERE session_id = ?1 AND id = ?2 AND type = 'idle' AND json_extract(data, '$.error.type') = ?3`;

export function reader(db: Database, ids?: readonly string[]) {
  const { roots } = screen(db, ids);
  const info = db.query<Root, [string]>(root);
  const span = db.query<Period, [string, string, number, number]>(period);
  return (id: string, bound = Number.MAX_SAFE_INTEGER) => {
    const found = roots.has(id) ? info.get(id) : null;
    if (!found || found.edge === null) return null;
    return span.get(id, filtered, Math.min(bound, found.edge), found.forked ? found.created : -1);
  };
}

export const stops = (file: string, ids: readonly string[]): Stop[] =>
  opened(file, (db) => {
    const read = reader(db, ids);
    return ids.flatMap((id) => {
      const found = read(id);
      return found ? [{ root: id, since: found.since, returned: found.returned }] : [];
    });
  });

export const opening = (file: string, id: string, message: string): boolean | null =>
  opened(file, (db) => {
    const row = db.query<{ seq: number }, [string, string, string]>(idle).get(id, message, filtered);
    const found = row && reader(db, [id])(id, row.seq + 1);
    return found ? found.first === message : null;
  });
