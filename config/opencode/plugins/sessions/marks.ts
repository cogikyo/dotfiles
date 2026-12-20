import { opened } from "../mail/store.ts";
import { attention, type Mark } from "./attention.ts";
import { screen } from "./inventory.ts";
import type { LiveSession } from "./roles.ts";
import { serial } from "./writes.ts";

export type Admission = { id: string; seq: number; metadata?: unknown };
type Host<Value> = {
  get: () => Promise<Omit<LiveSession, "metadata"> & { fork?: unknown; metadata?: Readonly<Record<string, Value>> }>;
  update: (metadata: Record<string, Value | Mark>) => Promise<unknown>;
};

const current = `
  WITH anchor AS (
    SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2 AND type = 'assistant'
  ), inputs AS (
    SELECT id, data FROM session_message WHERE session_id = ?1 AND type = 'user'
      AND seq > (SELECT seq FROM anchor)
    UNION ALL
    SELECT id, payload FROM session_inbox WHERE session_id = ?1 AND type = 'user'
      AND (?3 OR enqueued_seq > (SELECT seq FROM anchor))
    UNION ALL
    SELECT ?5 ->> '$.id', ?5 WHERE ?5 ->> '$.seq' > (SELECT seq FROM anchor)
  )
  SELECT 1 FROM anchor, session_v2 s WHERE s.id = ?1
    AND (s.revert IS NULL OR anchor.seq < (
      SELECT seq FROM session_message WHERE session_id = ?1 AND id = s.revert ->> '$.messageID'))
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND id = ?4 AND seq > anchor.seq)
    AND NOT EXISTS (
      SELECT 1 FROM inputs WHERE id NOT GLOB 'msg_aut_*'
        AND json_type(data, '$.metadata.automation') IS NULL AND json_type(data, '$.metadata.source') IS NULL
        AND json_type(data, '$.metadata.replay') IS NULL AND json_type(data, '$.metadata.origin') IS NULL
        AND json_type(data, '$.metadata.sessionOrigin') IS NULL AND json_type(data, '$.metadata.parkMenu') IS NOT 'true')`;

export function writeMark<Value>(
  file: string,
  sessionID: string,
  host: Host<Value>,
  change?: Omit<Mark, "root"> | Admission,
) {
  return serial(sessionID, async () => {
    const session = await host.get();
    const { attention: stored, ...metadata } = session.metadata ?? {};
    const next = change && "reason" in change ? change : undefined;
    if (!next && stored === undefined) return;
    const event = change && "seq" in change ? change : undefined;
    const previous = attention(session);
    const mark = next ? attention(session, { root: sessionID, ...next }) : previous;
    const valid =
      mark &&
      opened(
        file,
        (db) =>
          (!session.fork || !screen(db).hidden.has(sessionID)) &&
          db
            .query(current)
            .get(sessionID, mark.messageID, !!next, previous?.messageID ?? null, event ? JSON.stringify(event) : null),
      );
    if (!next) {
      if (!valid) await host.update(metadata);
      return;
    }
    if (!mark || !valid)
      throw new Error("questions: mark only an open top-level session with no newer decision or chat input");
    await host.update({ ...metadata, attention: mark });
  });
}

export const marked = (file: string, location: { directory: string; workspaceID?: string | null }) =>
  opened(file, (db) =>
    db
      .query<{ id: string }, [string, string | null]>(
        "SELECT id FROM session_v2 WHERE directory = ?1 AND workspace_id IS ?2 AND json_type(metadata, '$.attention') IS NOT NULL",
      )
      .all(location.directory, location.workspaceID ?? null),
  );
