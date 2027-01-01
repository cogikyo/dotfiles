import { opened } from "../mail/store.ts";
import { screen } from "./inventory.ts";
import { activity } from "./query.ts";

const live = `
  WITH RECURSIVE owners(id, ancestor) AS (
    SELECT session_id, session_id FROM job WHERE status = 'running' AND kind != 'subagent'
      AND (kind != 'shell' OR json_type(recovery, '$.persistent') IS NOT 'true')
    UNION
    SELECT owners.id, s.parent_id FROM owners JOIN session_v2 s ON s.id = owners.ancestor
      WHERE s.parent_id IS NOT NULL AND s.time_archived IS NULL
        AND iif(json_valid(s.metadata),
          json_type(s.metadata, '$.closed') IS NULL
            AND (s.metadata ->> '$.codemodeAgent.childID' = s.id
              AND json_type(s.metadata, '$.codemodeAgent.structured') IN ('true', 'false')
              AND json_type(s.metadata, '$.codemodeAgent.closed') = 'true') IS NOT TRUE,
          s.metadata IS NULL)
  )
  SELECT owners.id, s.id AS root FROM owners JOIN session_v2 s ON s.id = owners.ancestor
    WHERE s.parent_id IS NULL AND (${activity("s").busy} OR s.time_idle > ?2)
      AND iif(json_valid(s.metadata), json_type(s.metadata, '$.automation') IS NULL, s.metadata IS NULL)
      AND s.id IN (SELECT value FROM json_each(?1))`;

export function jobs(file: string, ids: readonly string[], now = Date.now()): string[] {
  if (!ids.length) return [];
  return opened(file, (db) => {
    const hits = db
      .query<{ id: string; root: string }, [string, number]>(live)
      .all(JSON.stringify(ids), now - 86_400_000);
    if (!hits.length) return [];
    const { roots, hidden } = screen(
      db,
      hits.map(({ id }) => id),
    );
    return [...new Set(hits.filter(({ id, root }) => roots.has(root) && !hidden.has(id)).map(({ root }) => root))];
  });
}
