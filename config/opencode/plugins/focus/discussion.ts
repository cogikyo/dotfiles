import type { Plugin } from "@opencode/plugin";
import { opened } from "../mail/store.ts";
import { barred, halts, humanInput } from "../sessions/hold.ts";
import { active } from "../sessions/roles.ts";
import { status } from "../sessions/snooze/ledger.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Discussion = { turn: string; at: string };

const key = Symbol.for("opencode.focus.discussions");
const host = globalThis as typeof globalThis & { [key]?: Map<string, Discussion> };
export const discussions = (host[key] ??= new Map());

const first = `
  WITH turn AS (
    SELECT id, type, seq, data FROM session_message
    WHERE session_id = ?1 AND type IN ('user', 'synthetic') AND seq > coalesce((
      SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type IN ('idle', 'compaction', 'location-switched')
    ), -1)
  )
  SELECT id FROM turn WHERE (
    (${humanInput("data", "lab")} AND json_type(data, '$.metadata.parkMenu') IS NOT 'true') OR (
      type = 'synthetic' AND data ->> '$.metadata.source' = 'question'
      AND data ->> '$.metadata.state' = 'answered'
      AND (data ->> '$.metadata.by' = 'user' OR (
        json_type(data, '$.metadata.by') IS NULL AND json_type(data, '$.metadata.answers') = 'array'
      ))
      AND json_type(data, '$.metadata.automation') IS NULL
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM turn WHERE type = 'synthetic' AND data ->> '$.metadata.source' = 'workflow'
      AND data ->> '$.metadata.state' = 'approved'
    UNION ALL SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'synthetic'
      AND payload ->> '$.metadata.source' = 'workflow' AND payload ->> '$.metadata.state' = 'approved'
  ) ORDER BY seq LIMIT 1`;

export function userTurn(file: string, session: Session) {
  if (active(session)?.role !== "owner" || session.metadata?.automation || session.revert) return;
  const { busy, idle } = session.time;
  if (busy === undefined || busy <= (idle ?? -1) || barred(file, session)) return;
  if (status(file, session.id).held) return;
  return opened(file, (db) => {
    if (halts(db, session)) return;
    return db.query<{ id: string }, [string]>(first).get(session.id)?.id;
  });
}
