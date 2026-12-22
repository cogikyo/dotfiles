import { SessionLegacy } from "@opencode/schema/session-legacy";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { conceal, type Link } from "./query.ts";
import { Cursor, type Page, type Read } from "./rpc.ts";

// Runs on the host's main thread, so a page of parts stays small; its cursor continues from there.
const partRows = 25;
const encode = Schema.encodeSync(Cursor);

const kin = `
  WITH RECURSIVE kin(id, parent, fork, title) AS (
    SELECT id, parent_id, fork_session_id, title FROM session_v2 WHERE id = ?1
    UNION
    SELECT s.id, s.parent_id, s.fork_session_id, s.title FROM kin JOIN session_v2 s ON s.id IN (kin.parent, kin.fork)
  )
  SELECT * FROM kin`;

const page = (data: string) => `
  SELECT id, type, seq, ${data} AS data,
    type = 'assistant' AND data ->> '$.time.completed' IS NULL
      AND seq = (SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type = 'assistant') AS live
  FROM session_message
  WHERE session_id = ?1 AND seq < CASE WHEN ?2 IS NULL THEN 9223372036854775807
    ELSE (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2) END
  ORDER BY seq DESC LIMIT ?3`;

const messages = page("json_remove(data, '$.content', '$.files', '$.native', '$.providerState', '$.providerContext')");

const steps = page(`json_object(
  'status', data -> '$.status', 'outcome', data -> '$.outcome', 'time', data -> '$.time',
  'model', data -> '$.model', 'tokens', data -> '$.tokens',
  'metadata', iif(data ->> '$.metadata.source' = 'subagent', data -> '$.metadata'))`);

// Paths into the part reuse SQLite's one parse of it; reading json_each's value instead copies every file.
const bare = (part: string) => `
  json_remove(CASE
    WHEN ${part} ->> '$.type' = 'text' THEN json_remove(${part}, '$.state')
    WHEN ${part} ->> '$.name' = 'questions' THEN json_replace(${part}, '$.state.content', json((
      SELECT json_group_array(${part} -> item.fullkey) FILTER (WHERE ${part} ->> (item.fullkey || '.type') <> 'file')
      FROM json_each(${part}, '$.state.content') item)))
    WHEN ${part} ->> '$.name' = 'workflow' THEN json_remove(${part}, '$.state.content')
    WHEN ${part} ->> '$.name' = 'mail' THEN json_remove(${part}, '$.state.content', '$.state.input')
    ELSE json_remove(${part}, '$.state.content', '$.state.input', '$.state.metadata')
  END, '$.native', '$.providerState', '$.providerResultState', '$.state.error', '$.state.data')`;

// Split rows, then inline items, as withParts() in packages/core/src/session/history.ts orders them.
const parts = `
  SELECT m.id AS message, m.seq, 0 AS inline, p.ordinal AS position, ${bare("p.data")} AS data
  FROM session_message m CROSS JOIN session_part p ON p.session_id = m.session_id AND p.message_id = m.id
  WHERE m.session_id = ?1 AND m.seq BETWEEN ?2 AND ?3 AND m.type = 'assistant'
    AND p.type <> 'reasoning'
  UNION ALL
  SELECT m.id, m.seq, 1, part.key, ${bare("part.value")}
  FROM session_message m, json_each(m.data, '$.content') part
  WHERE m.session_id = ?1 AND m.seq BETWEEN ?2 AND ?3 AND m.type = 'assistant'
    AND json_type(m.data, '$.content') = 'array' AND part.value ->> '$.type' <> 'reasoning'
  ORDER BY seq, inline, position`;

type Row = { id: string; type: string; seq: number; data: string; live: number };
type Part = { message: string; data: string };

export const read = (file: string, input: Read): Page | "missing" | "refusals" =>
  opened(file, (db) =>
    db.transaction(() => {
      const { sessionID, cursor, limit } = input;
      const family = db.query<Link, [string]>(kin).all(sessionID);
      if (!family.length) return "missing";
      const ids = new Set(family.map(({ id }) => id));
      for (const { parent, fork } of family)
        if ((parent && !ids.has(parent)) || (fork && !ids.has(fork))) return "refusals";
      if (conceal(family).has(sessionID)) return "refusals";
      const rows = db
        .query<Row, [string, string | null, number]>(input.steps ? steps : messages)
        .all(sessionID, cursor?.id ?? null, input.steps ? limit : Math.min(limit, partRows));
      const last = rows.at(-1);
      if (!last) return { data: [], cursor: {} };
      const content = input.steps
        ? undefined
        : Map.groupBy(
            db.query<Part, [string, number, number]>(parts).all(sessionID, last.seq, rows[0].seq),
            ({ message }) => message,
          );
      return {
        data: rows.map(({ id, type, data, live }) => {
          const stored = JSON.parse(data);
          if (content && type === "assistant")
            stored.content = content.get(id)?.map((part) => JSON.parse(part.data)) ?? [];
          return Object.assign(SessionLegacy.message(type, stored), { id, type }, live ? { live: true } : {});
        }),
        cursor: { next: encode({ id: last.id, order: "desc", direction: "next" }) },
      };
    })(),
  );
