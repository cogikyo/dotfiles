import { type DateTime, Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { opened, place } from "../mail/store.ts";
import { humanInput } from "../sessions/hold.ts";
import { content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { type Item, type Prompt, sends } from "./item.ts";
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
    current(entry) &&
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
const queued = `EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND NOT ${lost("type", "payload")})`;
export const his = (
  data: "data" | "payload",
) => `(type IN ('skill', 'shell', 'agent-switched') OR (${humanInput(data, "lab")})
  OR (${data} ->> '$.metadata.source' = 'goal' AND (type = 'user' OR ${data} ->> '$.description' GLOB 'Goal: *')))`;
const spoken = `
  SELECT data FROM session_message WHERE session_id = ?1 AND seq > ?2 AND ${his("data")}
  UNION ALL SELECT payload FROM session_inbox WHERE session_id = ?1 AND ${his("payload")}`;
const passive = "'assistant', 'idle', 'model-switched', 'system', 'compaction'";

const eligible = `
  s.parent_id IS NULL AND s.time_archived IS NULL AND s.revert IS NULL
  AND json_extract(s.metadata, '$.closed') IS NULL
  AND json_extract(s.metadata, '$.park') IS NULL AND json_extract(s.metadata, '$.automation') IS NULL
`;
const rested = "s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL";

const completed = `
  SELECT p.value AS part, s.title FROM session_v2 s JOIN session_message m ON m.session_id = s.id,
    json_each(${content("m")}) p
  WHERE ${eligible} AND s.id = ?1
    AND s.directory = ?5 AND s.workspace_id IS ?6
    AND m.id = ?3 AND m.type = 'assistant' AND json_extract(p.value, '$.id') = ?4
    AND m.time_created >= ?2 AND m.data ->> '$.agent' = 'collab'
    AND NOT EXISTS (SELECT 1 FROM session_message i, json_each(${content("i")}) t
      WHERE i.session_id = s.id AND i.seq >= m.seq AND i.type = 'assistant'
        AND json_extract(t.value, '$.type') = 'tool' AND (i.seq > m.seq OR t.key > p.key)
        AND NOT EXISTS (SELECT 1 FROM session_message w WHERE w.session_id = s.id AND w.seq > m.seq AND w.seq < i.seq
          AND w.type IN ('idle', 'synthetic', 'user')))`;

export function here(entry: Entry) {
  const location = place(entry.context.sessionID, entry.file);
  return location?.directory === entry.directory && location.workspaceID === (entry.workspaceID ?? null);
}

const registering = `
  SELECT time_idle >= time_busy AND time_suspended IS NULL AS idle FROM session_v2 s
  WHERE ${eligible} AND s.id = ?1 AND s.directory = ?2 AND s.workspace_id IS ?3`;

export function registration(entry: Entry) {
  const row = opened(entry.file, (db) =>
    db
      .query<{ idle: number | null }, [string, string, string | null]>(registering)
      .get(entry.context.sessionID, entry.directory, entry.workspaceID ?? null),
  );
  return !row ? "gone" : row.idle ? "idle" : "busy";
}

type Offer = { readonly sessionID: string; readonly messageID: string; readonly items?: readonly Item[] };
type Said = Prompt & { readonly metadata?: { readonly post?: { readonly form: string } } };

export function replies(file: string, { sessionID: root, messageID, items = [] }: Offer) {
  const confirms = (said: Said) => {
    const post = said.metadata?.post;
    return !!post && sends({ form: post.form, root, items }, said, post);
  };
  return opened(file, (db) => {
    const call = db
      .query<{ seq: number }, [string, string]>("SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2")
      .get(root, messageID);
    if (!call) return;
    const rows = db.query<{ data: string }, [string, number]>(spoken).all(root, call.seq);
    return rows.map(({ data }) => confirms(JSON.parse(data)));
  });
}

const guest = (data: "data" | "payload") => `type = 'user' AND (
  ${data} ->> '$.metadata.origin' = 'lab-guest'
  OR (json_type(${data}, '$.metadata.sender') IS NOT NULL AND (
    ${data} ->> '$.metadata.sender.kind' = 'owner'
    AND ${data} ->> '$.metadata.sender.device' IN ('phone','desktop','shared')
    AND json_remove(${data} -> '$.metadata.sender', '$.kind', '$.device') = '{}'
  ) IS NOT TRUE))`;
const strays = `
  WITH later AS (SELECT seq, type, data FROM session_message WHERE session_id = ?1
    AND seq > (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2))
  SELECT outcome, CASE
    WHEN EXISTS (SELECT 1 FROM later WHERE type = 'location-switched') THEN 'its session moved'
    WHEN EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'move')
      THEN 'a move of its session was requested'
    WHEN EXISTS (SELECT 1 FROM later WHERE ${guest("data")})
      OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND ${guest("payload")})
      THEN 'a guest message reached this session'
    WHEN outcome = 'interrupted' THEN 'the turn that offered it was interrupted' END AS why
  FROM (SELECT (SELECT data ->> '$.outcome' FROM later WHERE type = 'idle' ORDER BY seq LIMIT 1) AS outcome)`;

const historySince = ({ file, context: { sessionID, messageID } }: Entry) =>
  opened(file, (db) =>
    db.query<{ why: string | null; outcome: string | null }, [string, string]>(strays).get(sessionID, messageID)!,
  );

export const strayed = (entry: Entry) => historySince(entry).why ?? undefined;

export function cardFailure(entry: Entry) {
  const { why, outcome } = historySince(entry);
  return why ?? (outcome === "failed" ? "the turn that offered it failed" : undefined);
}

const superseded = (entry: Entry) =>
  replies(entry.file, { ...entry.context, items: entry.rows.map(({ item }) => item) })?.includes(false) ?? true;

export const dropped = (entry: Entry) => superseded(entry) || !!cardFailure(entry);

const noted = `
  SELECT 1 FROM (SELECT data FROM session_message WHERE session_id = ?1 AND type = 'synthetic'
    UNION ALL SELECT payload FROM session_inbox WHERE session_id = ?1)
  WHERE data ->> '$.metadata.source' = 'publish' AND data ->> '$.metadata.state' = 'withdrawn'
    AND data ->> '$.metadata.callID' = ?2 LIMIT 1`;

export const mourned = (file: string, sessionID: string, callID: string) =>
  opened(file, (db) => !!db.query(noted).get(sessionID, callID));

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
  if (!current(entry) || superseded(entry)) return false;
  const { why, outcome } = historySince(entry);
  return !why && outcome === "succeeded" && called(entry);
}

export const lasting = (entry: Entry) => !strayed(entry) && called(entry);

function called(entry: Entry) {
  const { sessionID, messageID, id } = entry.context;
  const rows = opened(entry.file, (db) =>
    db
      .query<{ part: string; title: string | null }, [string, number, string, string, string, string | null]>(completed)
      .all(sessionID, entry.busy, messageID, id, entry.directory, entry.workspaceID ?? null),
  );
  return (
    rows.length === 1 && !tag(rows[0].title ?? undefined)?.state && matches(id, entry.input, JSON.parse(rows[0].part))
  );
}

const recent = `
  SELECT s.id AS sessionID, s.title, s.time_busy AS busy, s.workspace_id AS workspaceID, m.id AS messageID,
    m.time_created AS startedAt, p.value AS part
  FROM session_v2 s CROSS JOIN session_message m CROSS JOIN json_each(${content("m")}) p
  WHERE ${eligible} AND ${rested} AND NOT ${queued}
    AND s.time_busy >= ?1 AND m.session_id = s.id AND m.type = 'assistant'
    AND (?2 IS NULL OR (s.directory = ?2 AND s.workspace_id IS ?3))
    AND m.time_created >= s.time_busy AND m.data ->> '$.agent' = 'collab'
    AND (instr(m.data, '"publish"') OR EXISTS (SELECT 1 FROM session_part t WHERE t.message_id = m.id
      AND t.type = 'tool' AND t.data ->> '$.name' = 'publish'))
    AND p.value ->> '$.name' = 'publish'
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle'
      AND i.data ->> '$.outcome' = 'succeeded') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq
      AND i.type NOT IN (${passive}))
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

export const standing = (entry: Entry) => (entry.chat?.admitted ? current(entry) && lasting(entry) : valid(entry));
