import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";

const Part = Schema.Union([
  Schema.Struct({ ord: Schema.Number, type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    ord: Schema.Number,
    type: Schema.Literal("tool"),
    name: Schema.String,
    status: Schema.String,
    input: Schema.Unknown,
  }),
]);
type Part = typeof Part.Type;

const Parts = Schema.fromJsonString(Schema.Array(Schema.Unknown));

export type Entry =
  | { kind: "user"; id: string; seq: number; at: number; text: string; files: number }
  | { kind: "answer"; id: string; seq: number; at: number; text: string }
  | { kind: "assistant"; id: string; seq: number; at: number; finish?: string; parts: readonly Part[] }
  | { kind: "idle"; id: string; seq: number; at: number; outcome?: string }
  | { kind: "compaction"; id: string; seq: number; at: number };

type Row = {
  seq: number;
  id: string;
  type: string;
  at: number;
  source: string | null;
  text: string | null;
  files: number | null;
  finish: string | null;
  outcome: string | null;
  parts: string | null;
};

const rows = `
  SELECT m.seq, m.id, m.type, m.time_created AS at,
    json_extract(m.data, '$.metadata.source') AS source,
    json_extract(m.data, '$.text') AS text,
    json_array_length(m.data, '$.files') AS files,
    json_extract(m.data, '$.finish') AS finish,
    json_extract(m.data, '$.outcome') AS outcome,
    CASE m.type WHEN 'assistant' THEN (
      SELECT json_group_array(
        CASE json_extract(part.value, '$.type')
          WHEN 'text' THEN json_object('ord', part.key, 'type', 'text', 'text', json_extract(part.value, '$.text'))
          ELSE json_object(
            'ord', part.key,
            'type', 'tool',
            'name', COALESCE(json_extract(part.value, '$.name'), 'tool'),
            'status', COALESCE(json_extract(part.value, '$.state.status'), 'unknown'),
            'input', CASE WHEN json_extract(part.value, '$.name') = 'workflow'
              THEN json(part.value -> '$.state.input') END)
        END ORDER BY part.key)
      FROM json_each(${content("m")}) part
      WHERE json_extract(part.value, '$.type') IN ('text', 'tool')
    ) END AS parts
  FROM session_message m
  WHERE m.session_id = ?1 AND (m.type IN ('user', 'assistant', 'idle') OR (m.type = 'synthetic'
    AND COALESCE(json_extract(m.data, '$.metadata.by'), 'user') = 'user'
    AND CASE json_extract(m.data, '$.metadata.source')
      WHEN 'question' THEN json_extract(m.data, '$.metadata.state') = 'answered'
      WHEN 'workflow' THEN json_extract(m.data, '$.metadata.state') = 'revise'
      WHEN 'park' THEN json_extract(m.data, '$.metadata.state') = 'change'
      WHEN 'publish' THEN EXISTS (
        SELECT 1 FROM json_each(m.data, '$.metadata.decisions') WHERE value = 'changes')
    END)
    OR (m.type = 'compaction' AND json_extract(m.data, '$.status') = 'completed'))`;

const latest = "SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type = 'assistant'";

/** A card's notice also tells the session what to do next, and that's out of date once it has compacted. */
function ruling(source: string | null, text: string) {
  switch (source) {
    case "workflow":
      return text.replace(/^The user requested changes.*? Request: /s, "Workflow changes requested: ");
    case "park":
      return text.replace(/^Load the park skill.*?\n/s, "Park changes requested: ");
    case "publish":
      return text
        .replace(/^ {3}Content: .*\n/gm, "")
        .replace(/^(\d+\. \w+ (?:approved|not now|changes requested))\. .*$/gm, "$1 back then.")
        .replace(/\nAn approval covers.*$/s, "")
        .replace(/\nApply it, then call publish again.*$/, "");
    default:
      return text;
  }
}

function decodeEntry(row: Row): Entry {
  const base = { id: row.id, seq: row.seq, at: row.at };
  if (row.type === "user") return { ...base, kind: "user", text: row.text ?? "", files: row.files ?? 0 };
  if (row.type === "synthetic") return { ...base, kind: "answer", text: ruling(row.source, row.text ?? "") };
  if (row.type === "idle") return { ...base, kind: "idle", outcome: row.outcome ?? undefined };
  if (row.type === "compaction") return { ...base, kind: "compaction" };
  const parts = Schema.decodeUnknownSync(Parts)(row.parts ?? "[]").filter(Schema.is(Part));
  return { ...base, kind: "assistant", finish: row.finish ?? undefined, parts };
}

const select = (sessionID: string, file: string, query: string): readonly Entry[] =>
  opened(file, (db) => db.query<Row, [string]>(`${query} ORDER BY m.seq`).all(sessionID)).map(decodeEntry);

export const history = (sessionID: string, file: string) => select(sessionID, file, rows);

/** The latest assistant message and everything after it, small enough to read on the server's thread. */
export const readTail = (sessionID: string, file: string) =>
  select(sessionID, file, `${rows} AND m.seq >= (${latest})`);
