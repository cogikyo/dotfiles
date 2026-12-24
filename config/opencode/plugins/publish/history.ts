import { DateTime, Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { opened, place } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { candidate, Input } from "./offer.ts";
import { current, type Entry, offers } from "./pending.ts";

type Call = {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly state?: { readonly status: string; readonly input?: unknown; readonly metadata?: unknown };
};

export const strict = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

function matches(id: string, input: Input, part: Call) {
  return (
    part.type === "tool" &&
    part.name === "publish" &&
    part.id === id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, input) &&
    (isDeepStrictEqual(part.state.metadata, { handoff: "publish" }) ||
      isDeepStrictEqual(part.state.metadata, { handoff: "publish", truncated: false }))
  );
}

export function awaiting(sessionID: string, busy: DateTime.Utc | number | undefined, messageID: string, part: Call) {
  const entry = offers.get(sessionID);
  return (
    !!entry &&
    !!busy &&
    (entry.restored || entry.busy === (typeof busy === "number" ? busy : DateTime.toEpochMillis(busy))) &&
    entry.context.messageID === messageID &&
    matches(entry.context.id, entry.input, part)
  );
}

const notice = (attributes: string, body: string) =>
  `'<background-result ${attributes}>\n${body}\n</background-result>'`;
const lost = (type: string, data: string) => `coalesce(${type} = 'synthetic'
  AND ${data} ->> '$.metadata.state' = 'cancelled'
  AND ${data} ->> '$.text' = CASE ${data} ->> '$.metadata.source'
    WHEN 'shell' THEN printf(${notice('kind="shell" id="%s" state="cancelled" command="%s"', "Command cancelled because the server restarted")},
      ${data} ->> '$.metadata.jobID', ${data} ->> '$.description')
    WHEN 'codemode' THEN printf(${notice('kind="codemode" id="%s" state="cancelled"', "Interrupted by server restart.")},
      ${data} ->> '$.metadata.jobID')
    WHEN 'generate_image' THEN printf(${notice('kind="image" id="%s" state="cancelled"', "Image request for %s was cancelled because the server restarted.")},
      ${data} ->> '$.metadata.jobID', ${data} ->> '$.metadata.path')
  END, 0)`;
const queued = (session: string) =>
  `EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ${session} AND NOT ${lost("type", "payload")})`;
const restart = `(i.type = 'synthetic' AND i.data ->> '$.metadata.notice' IS 'restart')`;

export function lostJob(file: string, item: { type: string; payload: object }) {
  try {
    return opened(
      file,
      (db) =>
        !!db
          .query<{ lost: number }, [string, string]>(`SELECT ${lost("?1", "?2")} AS lost`)
          .get(item.type, JSON.stringify(item.payload))?.lost,
    );
  } catch {
    return false;
  }
}

const eligible = `
  s.parent_id IS NULL AND s.time_archived IS NULL AND s.revert IS NULL AND s.time_compacting IS NULL
  AND json_extract(s.metadata, '$.closed') IS NULL
  AND json_extract(s.metadata, '$.park') IS NULL AND json_extract(s.metadata, '$.automation') IS NULL
  AND s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL
  AND NOT ${queued("s.id")}`;

const completed = `
  SELECT p.value AS part, s.title FROM session_v2 s JOIN session_message m ON m.session_id = s.id,
    json_each(${content("m")}) p
  WHERE ${eligible} AND s.id = ?1 AND (?2 IS NULL OR s.time_busy = ?2) AND s.directory = ?5 AND s.workspace_id IS ?6
    AND m.id = ?3 AND m.type = 'assistant' AND json_extract(p.value, '$.id') = ?4
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND i.type NOT IN ('assistant', 'idle', 'model-switched')
      AND NOT (?2 IS NULL AND (i.type = 'system' OR ${restart} OR ${lost("i.type", "i.data")})))
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.seq >= m.seq AND i.type = 'assistant'
        AND json_extract(t.value, '$.type') = 'tool' AND (i.seq > m.seq OR t.key > p.key))`;

export function here(entry: Entry) {
  const location = place(entry.context.sessionID, entry.file);
  return location?.directory === entry.directory && location.workspaceID === (entry.workspaceID ?? null);
}

const registering = `
  SELECT time_idle >= time_busy AND time_suspended IS NULL AS idle FROM session_v2 s
  WHERE s.id = ?1 AND (?2 IS NULL OR s.time_busy = ?2) AND s.directory = ?3 AND s.workspace_id IS ?4
    AND s.parent_id IS NULL AND s.time_archived IS NULL AND s.revert IS NULL
    AND NOT ${queued("s.id")}`;

export function registration(entry: Entry) {
  const row = opened(entry.file, (db) =>
    db
      .query<{ idle: number | null }, [string, number | null, string, string | null]>(registering)
      .get(entry.context.sessionID, entry.restored ? null : entry.busy, entry.directory, entry.workspaceID ?? null),
  );
  return !row ? "gone" : row.idle ? "idle" : "busy";
}

const newer = `
  SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND id = ?2)
  UNION ALL SELECT 1 FROM session_message i WHERE i.session_id = ?1
    AND i.seq > (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2)
    AND (i.type IN ('user', 'location-switched') OR (i.type = 'synthetic' AND NOT ${restart} AND NOT ${lost("i.type", "i.data")})
      OR (i.type = 'idle' AND i.data ->> '$.outcome' = 'interrupted'))
  UNION ALL SELECT 1 WHERE ${queued("?1")}
  LIMIT 1`;

export const replaced = (file: string, sessionID: string, messageID: string) =>
  opened(file, (db) => !!db.query(newer).get(sessionID, messageID));

const last = `
  SELECT m.id AS messageID, p.value ->> '$.id' AS callID FROM session_message m, json_each(${content("m")}) p
  WHERE m.session_id = ?1 AND m.type = 'assistant' AND p.value ->> '$.type' = 'tool'
    AND p.value ->> '$.name' = 'publish' AND p.value ->> '$.state.status' = 'completed'
    AND (instr(m.data, '"publish"') OR EXISTS (SELECT 1 FROM session_part t WHERE t.message_id = m.id
      AND t.type = 'tool' AND t.data ->> '$.name' = 'publish'))
  ORDER BY m.seq DESC LIMIT 1`;

export const latest = (file: string, sessionID: string) =>
  opened(file, (db) => db.query<{ messageID: string; callID: string }, [string]>(last).get(sessionID) ?? undefined);

export function valid(entry: Entry) {
  if (!current(entry)) return false;
  const { sessionID, messageID, id } = entry.context;
  const rows = opened(entry.file, (db) =>
    db
      .query<{ part: string; title: string | null }, [string, number | null, string, string, string, string | null]>(
        completed,
      )
      .all(sessionID, entry.restored ? null : entry.busy, messageID, id, entry.directory, entry.workspaceID ?? null),
  );
  return (
    rows.length === 1 && !tag(rows[0].title ?? undefined)?.state && matches(id, entry.input, JSON.parse(rows[0].part))
  );
}

const execution = `
  SELECT 1 FROM session_v2 s
  JOIN session_message m ON m.session_id = s.id AND m.id = ?2
  JOIN session_message n ON n.session_id = s.id AND n.type = 'synthetic' AND n.seq > m.seq
  WHERE s.id = ?1 AND s.directory = ?5 AND s.workspace_id IS NULL AND s.time_busy > s.time_idle
    AND s.time_archived IS NULL AND s.revert IS NULL
    AND n.data ->> '$.metadata.source' = 'publish' AND n.data ->> '$.metadata.state' = 'answered'
    AND n.data ->> '$.metadata.callID' = ?3 AND n.data ->> '$.metadata.formID' = ?4
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND (i.type IN ('user', 'location-switched') OR (i.seq > n.seq AND i.type = 'idle')))
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND type IN ('user', 'move'))`;

export function authorized(entry: Entry, formID: string) {
  const { sessionID, messageID, id } = entry.context;
  try {
    return (
      entry.owner.has(entry) &&
      current(entry) &&
      opened(entry.file, (db) => !!db.query(execution).get(sessionID, messageID, id, formID, entry.directory))
    );
  } catch {
    return false;
  }
}

const recent = `
  SELECT s.id AS sessionID, s.title, s.time_busy AS busy, s.workspace_id AS workspaceID, m.id AS messageID,
    m.time_created AS startedAt, p.value AS part
  FROM session_v2 s CROSS JOIN session_message m CROSS JOIN json_each(${content("m")}) p
  WHERE ${eligible} AND s.time_busy >= ?1 AND m.session_id = s.id AND m.type = 'assistant'
    AND (?2 IS NULL OR (s.directory = ?2 AND s.workspace_id IS ?3))
    AND m.time_created >= s.time_busy AND m.data ->> '$.agent' = 'collab'
    AND (instr(m.data, '"publish"') OR EXISTS (SELECT 1 FROM session_part t WHERE t.message_id = m.id
      AND t.type = 'tool' AND t.data ->> '$.name' = 'publish'))
    AND p.value ->> '$.name' = 'publish'
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle'
      AND i.data ->> '$.outcome' = 'succeeded') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND i.type NOT IN ('assistant', 'idle', 'model-switched'))
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.time_created >= s.time_busy AND i.type = 'assistant'
        AND t.value ->> '$.type' = 'tool' AND (i.seq > m.seq OR (i.seq = m.seq AND t.key > p.key)
          OR (t.value ->> '$.name' = 'publish' AND (i.seq < m.seq OR t.key < p.key))))`;

type Prior = {
  sessionID: string;
  title: string | null;
  workspaceID: string | null;
  messageID: string;
  busy: number;
  startedAt: number;
  part: string;
};

export function history(file: string, since: number, location?: { directory: string; workspaceID?: string }) {
  return opened(file, (db) =>
    db
      .query<Prior, [number, string | null, string | null]>(recent)
      .all(since, location?.directory ?? null, location?.workspaceID ?? null),
  ).flatMap(({ sessionID, messageID, title, workspaceID, busy, startedAt, part }) => {
    const live = offers.get(sessionID);
    if (tag(title ?? undefined)?.state || (live && (!live.file || live.file === file))) return [];
    const call: Call = JSON.parse(part);
    const input = Option.getOrUndefined(strict(call.state?.input));
    if (!call.id || !input || !matches(call.id, input, call) || (workspaceID && candidate(input))) return [];
    return [{ sessionID, messageID, callID: call.id, busy, startedAt, input }];
  });
}
