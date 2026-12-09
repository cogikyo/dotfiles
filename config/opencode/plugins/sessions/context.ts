import { finish } from "../compact/limits.ts";
import { measured, type Tokens } from "../lanes/label.ts";
import { opened } from "../mail/store.ts";

type Row = { id: string; type: string; status: string | null; tokens: string | null };

const columns = `id, type, seq, json_extract(data, '$.status') AS status, json_extract(data, '$.tokens') AS tokens`;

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

type Entry = { id: string; type: string; status: string | null; tokens?: Tokens };

const json = (text: string | null) => (text === null ? undefined : JSON.parse(text));

const entry = (row: Row): Entry => ({
  id: row.id,
  type: row.type,
  status: row.status,
  tokens: json(row.tokens),
});

export const measure = (file: string, roots: readonly string[]) =>
  opened(file, (db) => {
    const query = db.query<Row, [string]>(window);
    return Object.fromEntries(
      roots.flatMap((root) => {
        const found = measured(query.all(root).map(entry));
        return found && found.tokens > 0 ? [[root, { tokens: found.tokens, limit: finish }]] : [];
      }),
    );
  });
