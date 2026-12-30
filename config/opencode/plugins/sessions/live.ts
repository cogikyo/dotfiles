import type { Database, SQLQueryBindings } from "bun:sqlite";
import { running } from "../run/state.ts";
import { activity, list, required } from "./query.ts";
import type { Query } from "./server.ts";

const kinds = (label: string, column: string, known: string[], from: string) =>
  `(SELECT group_concat(DISTINCT reason ORDER BY reason) FROM (SELECT '${label} ' ||
    iif(${column} IN (${list(known)}), ${column}, 'other') AS reason FROM ${from}))`;

export function reasons(session: string, schema: string, active = running()) {
  const is = activity(session, schema);
  const runs = list(active.map((run) => run.sessionID));
  return `concat_ws(',', iif(${is.busy}, 'busy'), iif(${is.suspended}, 'suspended'),
    iif(${is.compacting}, 'compacting'), iif(${session}.id IN (${runs}), 'run'),
    ${kinds("queued", "type", ["user", "synthetic", "compaction", "move"], is.inbox)},
    ${kinds("job", "kind", ["shell", "subagent", "image", "video", "codemode"], is.jobs)})`;
}

export function live(db: Database, args: Query, raw: string) {
  const id = required(args.session, "session");
  if (!db.query("SELECT 1 FROM session_v2 WHERE id = ?1").get(id)) throw new Error(`no session ${id}`);
  return db
    .query<{ id: string; reasons: string }, SQLQueryBindings[]>(
      `WITH RECURSIVE tree(id) AS (
         SELECT ?1 UNION SELECT child.id FROM session_v2 AS child JOIN tree ON child.parent_id = tree.id
       )
       SELECT s.id, ${reasons("s", raw)} AS reasons
       FROM tree JOIN session_v2 AS s ON s.id = tree.id
       WHERE reasons != ''
       ORDER BY s.id != ?1, s.time_created, s.id
       LIMIT ?2 OFFSET ?3`,
    )
    .all(id, args.limit, args.offset ?? 0)
    .map((row) => ({ id: row.id, reasons: row.reasons.split(",") }));
}
