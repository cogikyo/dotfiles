import type { Plugin } from "@opencode/plugin";
import { opened } from "../mail/store.ts";
import { barred, halts, humanInput } from "../sessions/hold.ts";
import { active } from "../sessions/roles.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Discussion = { turn: string; at: string };

const key = Symbol.for("opencode.focus.discussions");
const host = globalThis as typeof globalThis & { [key]?: Map<string, Discussion> };
export const discussions = (host[key] ??= new Map());

const latest = `
  SELECT id, (${humanInput("data", "lab")}) OR (
    type = 'synthetic' AND data ->> '$.metadata.source' = 'question'
    AND data ->> '$.metadata.state' = 'answered' AND coalesce(data ->> '$.metadata.by', 'user') = 'user'
  ) AS human FROM session_message
  WHERE session_id = ? AND (type IN ('idle', 'user', 'compaction', 'location-switched') OR
    (type = 'synthetic' AND (json_type(data, '$.metadata.automation') IS NOT NULL
      OR data ->> '$.metadata.source' IN ('mail', 'automation', 'workflow')
      OR (data ->> '$.metadata.source' = 'question' AND data ->> '$.metadata.state' = 'answered'))))
  ORDER BY seq DESC LIMIT 1`;

export function userTurn(file: string, session: Session) {
  if (active(session)?.role !== "owner" || session.metadata?.automation || session.revert) return;
  const { busy, idle } = session.time;
  if (busy === undefined || busy <= (idle ?? -1) || barred(file, session)) return;
  return opened(file, (db) => {
    if (halts(db, session)) return;
    const row = db.query<{ id: string; human: number }, [string]>(latest).get(session.id);
    return row?.human ? row.id : undefined;
  });
}
