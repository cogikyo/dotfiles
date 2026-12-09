import { measured, type Tokens } from "../lanes/label.ts";
import { opened } from "../mail/store.ts";

type Listed = { readonly providerID: string; readonly id: string; readonly limit: { readonly context: number } };

type Ref = { providerID: string; id: string };

type Row = { id: string; type: string; status: string | null; tokens: string | null; model: string | null };

const columns = `id, type, seq, json_extract(data, '$.status') AS status,
  json_extract(data, '$.tokens') AS tokens, json_extract(data, '$.model') AS model`;

const window = `
  WITH edge AS (
    SELECT CASE WHEN json_extract(revert, '$.messageID') IS NULL THEN 9223372036854775807
      ELSE (SELECT seq FROM session_message WHERE session_id = ?1 AND id = json_extract(revert, '$.messageID'))
    END AS seq
    FROM session_v2 WHERE id = ?1
  )
  SELECT * FROM (
    SELECT ${columns} FROM session_message
    WHERE session_id = ?1 AND type = 'compaction' AND seq < (SELECT seq FROM edge)
      AND json_extract(data, '$.status') = 'completed'
    ORDER BY seq DESC LIMIT 1
  )
  UNION ALL
  SELECT * FROM (
    SELECT ${columns} FROM session_message
    WHERE session_id = ?1 AND type = 'assistant' AND seq < (SELECT seq FROM edge)
      AND json_extract(data, '$.tokens') IS NOT NULL
    ORDER BY seq DESC LIMIT 1
  )
  ORDER BY seq`;

type Entry = { id: string; type: string; status: string | null; tokens?: Tokens; model?: Ref };

const json = (text: string | null) => (text === null ? undefined : JSON.parse(text));

const entry = (row: Row): Entry => ({
  id: row.id,
  type: row.type,
  status: row.status,
  tokens: json(row.tokens),
  model: json(row.model),
});

export const measure = (file: string, roots: readonly string[], list: readonly Listed[]) =>
  opened(file, (db) => {
    const query = db.query<Row, [string]>(window);
    return Object.fromEntries(
      roots.flatMap((root) => {
        const found = measured(query.all(root).map(entry));
        if (!found || found.tokens <= 0) return [];
        const { model } = found.last;
        const limit =
          model && list.find((info) => info.providerID === model.providerID && info.id === model.id)?.limit.context;
        return [[root, { tokens: found.tokens, ...(limit ? { limit } : {}) }]];
      }),
    );
  });
