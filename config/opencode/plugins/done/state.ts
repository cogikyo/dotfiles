import { Form } from "@opencode/schema/form";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";
import { realpathSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { opened } from "../mail/store.ts";
import { running } from "../run/state.ts";
import { activity, content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { choice, form, Input } from "./offer.ts";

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

const completed = `
  json_extract(p.value, '$.type') = 'tool' AND json_extract(p.value, '$.name') = 'done'
  AND json_extract(p.value, '$.id') = ?4 AND json_extract(p.value, '$.state.status') = 'completed'
  AND json_extract(p.value, '$.state.metadata.handoff') = 'done'
  AND json_type(p.value, '$.state.input') = 'object'`;

const current = `
  SELECT json_extract(p.value, '$.state.input') AS input
  FROM session_v2 s JOIN session_message m ON m.session_id = s.id, json_each(${content("m")}) p
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.time_busy = ?2
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
    AND m.id = ?3 AND m.type = 'assistant' AND ${completed}
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id = s.id AND newer.seq > m.seq
      AND newer.type IN ('user', 'synthetic', 'location-switched', 'compaction'))
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = ?5
    AND (?5 = 0 OR (s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL))`;

// The host repairs a call before running it but stores what the agent sent, which later checks and Lab read.
export function asSent(file: string, { messageID, id }: Tool.Context, input: Input) {
  const row = opened(file, (db) =>
    db
      .query<{ input: string }, [string, string]>(
        `SELECT json_extract(p.value, '$.state.input') AS input
         FROM session_message m, json_each(${content("m")}) p
         WHERE m.id = ? AND json_extract(p.value, '$.type') = 'tool' AND json_extract(p.value, '$.id') = ?
           AND json_type(p.value, '$.state.input') = 'object'`,
      )
      .get(messageID, id),
  );
  return !!row && isDeepStrictEqual(JSON.parse(row.input), input);
}

export function valid(file: string, offer: { context: Tool.Context; busy: number; input: Input }, idle: boolean) {
  const { sessionID, messageID, id } = offer.context;
  const row = opened(file, (db) =>
    db
      .query<{ input: string }, [string, number, string, string, number]>(current)
      .get(sessionID, offer.busy, messageID, id, Number(idle)),
  );
  return !!row && isDeepStrictEqual(JSON.parse(row.input), offer.input);
}

const latest = `
  SELECT seq, type, data -> '$.metadata' AS metadata FROM session_message
  WHERE session_id = ?1 AND seq < (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2 AND type = 'assistant')
    AND (type IN ('user', 'idle', 'location-switched', 'compaction')
      OR (type = 'synthetic' AND (json_type(data, '$.metadata.source') IS NOT NULL
        OR json_type(data, '$.metadata.instruction.paths') IS NOT 'array')))
  ORDER BY seq DESC LIMIT 1`;

const Cleanup = Schema.Struct({
  source: Schema.Literal("done"),
  state: Schema.Literal("cleanup"),
  formID: Form.ID,
  callID: Schema.NonEmptyString,
});

export function cleanupNote(file: string, { sessionID, messageID }: Tool.Context) {
  const row = opened(file, (db) =>
    db
      .query<{ seq: number; type: string; metadata: string | null }, [string, string]>(latest)
      .get(sessionID, messageID),
  );
  if (row?.type !== "synthetic" || !row.metadata) return;
  const note: unknown = JSON.parse(row.metadata);
  if (Schema.is(Cleanup)(note)) return { ...note, seq: row.seq };
}

const original = `
  SELECT json_extract(p.value, '$.state.input') AS input FROM session_message m, json_each(${content("m")}) p
  WHERE m.session_id = ?1 AND m.id = ?3 AND m.type = 'assistant' AND m.seq < ?2 AND ${completed}
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = ?1 AND i.seq > m.seq AND i.seq < ?2
      AND i.type IN ('user', 'synthetic', 'idle', 'location-switched', 'compaction')) = 1
    AND EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = ?1 AND i.seq > m.seq AND i.seq < ?2
      AND i.type = 'idle' AND json_extract(i.data, '$.outcome') = 'succeeded')`;

export function confirmed(
  file: string,
  sessionID: string,
  note: typeof Cleanup.Type & { seq: number },
  detail: Form.Detail,
) {
  const { state, ...info } = detail;
  const tool = info.metadata?.tool;
  if (!Schema.is(Schema.Struct({ messageID: Schema.NonEmptyString }))(tool)) return;
  if (state.status !== "answered" || choice(state.answer) !== "cleanup") return;
  const row = opened(file, (db) =>
    db
      .query<{ input: string }, [string, number, string, string]>(original)
      .get(sessionID, note.seq, tool.messageID, note.callID),
  );
  if (!row) return;
  const input: unknown = JSON.parse(row.input);
  if (!Schema.is(Input)(input)) return;
  const call = { sessionID, messageID: tool.messageID, id: note.callID };
  if (isDeepStrictEqual(info, form(call, input, note.formID))) return { formID: note.formID, flags: input.flags };
}

const is = activity("s");

const family = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 child JOIN tree ON child.parent_id = tree.id
  )
  SELECT s.id, s.parent_id AS parent, s.directory, s.idle_outcome AS outcome, s.time_busy AS busy,
    json_extract(s.metadata, '$.lane') AS lane, json_extract(s.metadata, '$.closed') IS NOT NULL AS closed,
    json_extract(s.metadata, '$."$opencode_experimental_cwd".absolute') AS cwd,
    ((s.id != ?1 OR ?2 IS NULL OR s.time_busy IS NOT ?2) AND (${is.suspended} OR ${is.busy}))
      OR ${is.compacting}
      OR EXISTS (SELECT 1 FROM ${is.inbox})
      OR EXISTS (SELECT 1 FROM ${is.jobs}) AS active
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
  const runs = new Set(running().map((run) => run.sessionID));
  return opened(file, (db) => db.query<Member, [string, number | null]>(family).all(sessionID, offering ?? null)).map(
    (member) => (runs.has(member.id) ? { ...member, active: 1 } : member),
  );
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
