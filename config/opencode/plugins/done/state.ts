import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { realpathSync } from "node:fs";
import path from "node:path";
import { opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";

export function ineligible(session: Session.Info) {
  return (
    session.parentID ||
    session.time.archived ||
    session.revert ||
    session.metadata?.closed ||
    session.metadata?.park ||
    session.metadata?.automation ||
    tag(session.title)?.state
  );
}

const current = `
  SELECT 1 FROM session_v2 s JOIN session_message m ON m.session_id = s.id
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.time_busy = ?2
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
    AND m.id = ?3 AND m.type = 'assistant'
    AND EXISTS (SELECT 1 FROM json_each(${content("m")}) p
      WHERE json_extract(p.value, '$.type') = 'tool' AND json_extract(p.value, '$.name') = 'done'
        AND json_extract(p.value, '$.id') = ?4 AND json_extract(p.value, '$.state.status') = 'completed'
        AND json_extract(p.value, '$.state.metadata.handoff') = 'done')
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id = s.id AND newer.seq > m.seq
      AND newer.type IN ('user', 'synthetic', 'location-switched', 'compaction'))
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = ?5
    AND (?5 = 0 OR (s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL))`;

export function valid(file: string, context: Tool.Context, busy: number, idle: boolean) {
  const { sessionID, messageID, id } = context;
  return opened(file, (db) => !!db.query(current).get(sessionID, busy, messageID, id, Number(idle)));
}

const family = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 child JOIN tree ON child.parent_id = tree.id
  )
  SELECT s.id, s.parent_id AS parent, s.directory, s.idle_outcome AS outcome, s.time_busy AS busy,
    json_extract(s.metadata, '$.lane') AS lane, json_extract(s.metadata, '$.closed') IS NOT NULL AS closed,
    json_extract(s.metadata, '$."$opencode_experimental_cwd".absolute') AS cwd,
    ((s.id != ?1 OR ?2 IS NULL OR s.time_busy IS NOT ?2) AND
      (s.time_suspended IS NOT NULL OR coalesce(s.time_busy, -1) > coalesce(s.time_idle, -1)))
      OR s.time_compacting IS NOT NULL
      OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id)
      OR EXISTS (SELECT 1 FROM job WHERE session_id = s.id AND status = 'running') AS active
  FROM tree JOIN session_v2 s ON s.id = tree.id`;

type Member = {
  id: string;
  parent: string | null;
  directory: string;
  cwd: string | null;
  lane: string | null;
  closed: number;
  outcome: string | null;
  busy: number | null;
  active: number;
};

export function members(file: string, sessionID: string, offering?: number) {
  return opened(file, (db) => db.query<Member, [string, number | null]>(family).all(sessionID, offering ?? null));
}

const locations = `
  SELECT DISTINCT directory, path, json_extract(metadata, '$."$opencode_experimental_cwd".absolute') AS cwd
  FROM session_v2`;

type Location = { directory: string; path: string | null; cwd: string | null };

export function occupied(file: string, dir: string) {
  const inside = (location: string) => location === dir || location.startsWith(`${dir}/`);
  const paths = opened(file, (db) => db.query<Location, []>(locations).all());
  return paths.some((row) => {
    for (const location of [row.directory, row.cwd, row.path && path.resolve(row.directory, row.path)]) {
      if (!location) continue;
      if (inside(path.resolve(location))) return true;
      try {
        if (inside(realpathSync(location))) return true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    return false;
  });
}
