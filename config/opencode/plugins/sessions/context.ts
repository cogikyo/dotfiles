import { ladder, type Ref } from "../compact/limits.ts";
import { measured, type Tokens } from "../lanes/label.ts";
import { opened } from "../mail/store.ts";

type Row = {
  id: string;
  type: string;
  status: string | null;
  tokens: string | null;
  model: string | null;
  selected: string | null;
};

const columns = `id, type, seq, json_extract(data, '$.status') AS status, json_extract(data, '$.tokens') AS tokens, json_extract(data, '$.model') AS model`;

const window = `
  WITH edge AS (
    SELECT model AS selected,
      CASE WHEN json_extract(revert, '$.messageID') IS NULL THEN 9223372036854775807
        ELSE (SELECT seq FROM session_message WHERE session_id = ?1 AND id = json_extract(revert, '$.messageID'))
      END AS seq
    FROM session_v2 WHERE id = ?1
  )
  SELECT * FROM (
    SELECT ${columns}, (SELECT selected FROM edge) AS selected FROM session_message
    WHERE session_id = ?1 AND type = 'compaction' AND seq < (SELECT seq FROM edge)
      AND json_extract(data, '$.status') = 'completed'
    ORDER BY seq DESC LIMIT 1
  )
  UNION ALL
  SELECT * FROM (
    SELECT ${columns}, (SELECT selected FROM edge) AS selected FROM session_message
    WHERE session_id = ?1 AND type = 'assistant' AND seq < (SELECT seq FROM edge)
      AND json_extract(data, '$.tokens') IS NOT NULL
    ORDER BY seq DESC LIMIT 1
  )
  ORDER BY seq`;

type Entry = { id: string; type: string; status: string | null; tokens?: Tokens; model?: Ref; selected?: Ref };

const json = (text: string | null) => (text === null ? undefined : JSON.parse(text));

function ref(text: string | null): Ref | undefined {
  const value: unknown = json(text);
  if (typeof value !== "object" || value === null) return undefined;
  const providerID = "providerID" in value && typeof value.providerID === "string" ? value.providerID : undefined;
  const id = "id" in value && typeof value.id === "string" ? value.id : undefined;
  return providerID && id ? { providerID, id } : undefined;
}

const entry = (row: Row): Entry => ({
  id: row.id,
  type: row.type,
  status: row.status,
  tokens: json(row.tokens),
  model: ref(row.model),
  selected: ref(row.selected),
});

export const measure = (file: string, roots: readonly string[]) =>
  opened(file, (db) => {
    const query = db.query<Row, [string]>(window);
    return Object.fromEntries(
      roots.flatMap((root) => {
        const found = measured(query.all(root).map(entry));
        if (!found || found.tokens <= 0) return [];
        const model = found.last.selected ?? found.last.model;
        return [[root, { tokens: found.tokens, limit: ladder(model).target }]];
      }),
    );
  });
