import { Form } from "@opencode/schema/form";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { WAKE } from "../compact/nudge.ts";
import { above, chain } from "../focus/links.ts";
import { current as receipts, reader } from "../mail/store.ts";
import { running } from "../run/state.ts";
import { humanInput } from "../sessions/hold.ts";
import { activity, content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { choice, form, Input } from "./offer.ts";

const opened = reader("done-state");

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

const is = activity("s");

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
    AND NOT EXISTS (SELECT 1 FROM ${is.inbox})
    AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id = s.id AND newer.seq > m.seq
      AND newer.type IN ('user', 'synthetic', 'location-switched', 'compaction')
      AND NOT (newer.type = 'synthetic' AND newer.data ->> '$.metadata.source' IS 'commons'))
    AND (SELECT count(*) FROM session_message i WHERE i.session_id = s.id AND i.seq > m.seq AND i.type = 'idle') = ?5
    AND (?5 = 0 OR (s.idle_outcome = 'succeeded' AND s.time_idle >= s.time_busy AND s.time_suspended IS NULL))`;

// The host repairs a call before running it but stores what the agent sent, which later checks and Lab read.
export function asSent(file: string, { messageID, id, sessionID }: Tool.Context, input: unknown, name = "done") {
  const row = opened(file, (db) =>
    db
      .query<{ input: string }, [string, string, string, string]>(
        `SELECT json_extract(p.value, '$.state.input') AS input
         FROM session_message m, json_each(${content("m")}) p
         WHERE m.id = ? AND json_extract(p.value, '$.type') = 'tool' AND json_extract(p.value, '$.id') = ?
           AND json_type(p.value, '$.state.input') = 'object' AND m.session_id = ? AND p.value ->> '$.name' = ?`,
      )
      .get(messageID, id, sessionID, name),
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
      OR (type = 'synthetic' AND data ->> '$.metadata.source' IS NOT 'commons'
        AND (json_type(data, '$.metadata.source') IS NOT NULL
        OR json_type(data, '$.metadata.instruction.paths') IS NOT 'array')))
  ORDER BY seq DESC LIMIT 1`;

export function cleanupNote(file: string, { sessionID, messageID }: Tool.Context) {
  const row = opened(file, (db) =>
    db
      .query<{ seq: number; type: string; metadata: string | null }, [string, string]>(latest)
      .get(sessionID, messageID),
  );
  if (row?.type !== "synthetic" || !row.metadata) return;
  const note: unknown = JSON.parse(row.metadata);
  if (Schema.is(Followup)(note) && note.state === "cleanup") return { ...note, seq: row.seq };
}

const previousWake =
  "Compaction finished while the session was idle; follow the recovery line in the checkpoint summary.";

const inputs = `
  SELECT id, seq, type, data -> '$.metadata' AS metadata, data ->> '$.text' AS text,
    (${humanInput("data", "lab")}) AS human,
    coalesce((SELECT p.type FROM session_message p WHERE p.session_id = ?1 AND p.seq < m.seq
      AND p.type IN ('idle','assistant','user','synthetic')
      AND NOT (p.type = 'synthetic' AND p.data ->> '$.metadata.source' IS 'commons')
      ORDER BY p.seq DESC LIMIT 1), 'idle') = 'idle' AS wake
  FROM session_message m
  WHERE session_id = ?1 AND seq < (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2)
    AND (type = 'user' OR (type = 'synthetic' AND data ->> '$.metadata.notice' IS NOT 'restart'
      AND coalesce(data ->> '$.metadata.source','') NOT IN ('subagent','shell','lanes','revive','commons')
      AND NOT (data ->> '$.metadata.source' IS 'question' AND data ->> '$.metadata.state' IS 'check')
      AND json_type(data, '$.metadata.instruction.paths') IS NOT 'array'
      AND data ->> '$.text' IS NOT ?3 AND data ->> '$.text' IS NOT ?4))
  ORDER BY seq DESC`;

type Source = {
  id: string;
  seq: number;
  type: string;
  metadata: string | null;
  text: string | null;
  human: number;
  wake: number;
};

const command = "Treat `/done` as a user request under **Finishing** in `COLLAB.md`.";
const lab =
  "Load the `done` skill and follow it.\n\nFocus: Use the `done` tool to offer the Finished choices. Do not close or tag this session without my explicit choice.";

const Followup = Schema.Struct({
  source: Schema.Literal("done"),
  state: Schema.Literals(["cleanup", "recheck"]),
  formID: Form.ID,
  callID: Schema.NonEmptyString,
});

export function source(file: string, { sessionID, messageID }: Tool.Context) {
  return opened(file, (db) => {
    const letters: { id: string; message: string }[] = [];
    for (const row of db
      .query<Source, [string, string, string, string]>(inputs)
      .iterate(sessionID, messageID, WAKE, previousWake)) {
      const meta = row.type === "synthetic" && row.metadata ? JSON.parse(row.metadata) : undefined;
      const human =
        !!row.human || (meta?.source === "question" && meta.state === "answered" && (meta.by ?? "user") === "user");
      if (meta?.source === "mail" && typeof meta.id === "string") letters.push({ id: meta.id, message: row.id });
      if (!human && !row.wake && meta?.source !== "done") continue;
      const direct = !!row.human && (row.text === "/done" || row.text?.startsWith(`${command}\n`) || row.text === lab);
      const note = Schema.is(Followup)(meta) ? { ...meta, seq: row.seq } : undefined;
      return { seq: row.seq, human, direct, note, letters };
    }
    return { seq: -1, human: false, direct: false, note: undefined, letters };
  });
}

export function overseer(file: string, sessionID: string, letter: { id: string; message: string }) {
  const receipt = receipts(file)?.find(letter.id);
  if (receipt?.status !== "delivered" || receipt.hostID !== letter.message) return;
  const { mail } = receipt;
  if (mail.automation || mail.to !== sessionID || !/\bdone\b/iu.test(mail.body.split("\n")[0])) return;
  const links = above(file, [sessionID]);
  if (chain(sessionID, links).includes(mail.from) && !links.get(mail.from)?.hidden) return mail.from;
}

const checked = `
  SELECT 1 FROM session_message m CROSS JOIN session_part p ON p.message_id = m.id
  WHERE m.session_id = ?1 AND p.session_id = ?1 AND p.type = 'tool' AND m.type = 'assistant' AND m.seq > ?3
    AND m.seq < (SELECT seq FROM session_message WHERE id = ?2 AND session_id = ?1)
    AND p.data ->> '$.name' = 'done' AND p.data ->> '$.state.status' = 'completed' LIMIT 1`;

export function first(file: string, { sessionID, messageID }: Tool.Context, since: number) {
  return opened(file, (db) => !db.query(checked).get(sessionID, messageID, since));
}

// Mail held behind the card arrives with the tap, after the idle and just before the note.
const original = `
  SELECT json_extract(p.value, '$.state.input') AS input FROM session_message m, json_each(${content("m")}) p
  WHERE m.session_id = ?1 AND m.id = ?3 AND m.type = 'assistant' AND m.seq < ?2 AND ${completed}
    AND EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = ?1 AND i.seq > m.seq AND i.seq < ?2
      AND i.type = 'idle' AND json_extract(i.data, '$.outcome') = 'succeeded'
      AND NOT EXISTS (SELECT 1 FROM session_message o WHERE o.session_id = ?1 AND o.seq > m.seq AND o.seq < ?2
        AND o.id != i.id AND (o.type IN ('user', 'idle', 'location-switched', 'compaction')
          OR (o.type = 'assistant' AND o.seq > i.seq)
          OR (o.type = 'synthetic' AND o.data ->> '$.metadata.source' IS NOT 'commons'
            AND NOT (o.seq > i.seq AND o.data ->> '$.metadata.source' IS 'mail'
            AND o.data ->> '$.metadata.intake' IS NOT 'workflow')))))`;

export function confirmed(
  file: string,
  sessionID: string,
  note: typeof Followup.Type & { seq: number },
  detail: Form.Detail,
) {
  const { state, ...info } = detail;
  const tool = info.metadata?.tool;
  if (!Schema.is(Schema.Struct({ messageID: Schema.NonEmptyString }))(tool)) return;
  if (state.status !== "answered" || choice(state.answer) !== note.state) return;
  const row = opened(file, (db) =>
    db
      .query<{ input: string }, [string, number, string, string]>(original)
      .get(sessionID, note.seq, tool.messageID, note.callID),
  );
  if (!row) return;
  const input: unknown = JSON.parse(row.input);
  if (!Schema.is(Input)(input)) return;
  const call = { sessionID, messageID: tool.messageID, id: note.callID };
  if (isDeepStrictEqual(info, form(call, input, note.formID)))
    return { formID: note.formID, flags: input.flags, summary: input.summary, messageID: tool.messageID };
}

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
