WITH RECURSIVE
tree AS (SELECT id FROM session_v2 WHERE (id = ?1 OR parent_id = ?1) AND time_updated >= ?2),
inputs AS NOT MATERIALIZED (
  SELECT sm.session_id AS sid, CAST(json_extract(c.value, '$.state.input') AS TEXT) AS s
  FROM session_message sm, json_each(sm.data, '$.content') c
  WHERE sm.type = 'assistant'
    AND json_type(sm.data, '$.content') = 'array'
    AND json_extract(c.value, '$.type') = 'tool'
    AND CAST(json_extract(c.value, '$.state.input') AS TEXT) LIKE '%/tmp/opencode/%'
  UNION ALL
  SELECT sp.session_id, CAST(json_extract(sp.data, '$.state.input') AS TEXT)
  FROM session_part sp
  WHERE sp.type = 'tool'
    AND CAST(json_extract(sp.data, '$.state.input') AS TEXT) LIKE '%/tmp/opencode/%'
),
local_inputs AS MATERIALIZED (
  SELECT s FROM inputs
  WHERE sid IN (SELECT id FROM tree) AND s GLOB '*/tmp/opencode/[^< "/\]*'
),
peers AS MATERIALIZED (
  SELECT id FROM session_v2
  WHERE EXISTS (SELECT 1 FROM local_inputs)
    AND time_updated >= ?2 AND id NOT IN (SELECT id FROM tree)
),
occ(own, rest) AS (
  SELECT 1, substr(s, instr(s, '/tmp/opencode/') + 14) FROM local_inputs
  UNION ALL
  SELECT 0, substr(s, instr(s, '/tmp/opencode/') + 14) FROM inputs WHERE sid IN (SELECT id FROM peers)
  UNION ALL
  SELECT own, substr(rest, instr(rest, '/tmp/opencode/') + 14) FROM occ WHERE instr(rest, '/tmp/opencode/') > 0
),
names AS (
  SELECT own, substr(rest, 1, min(
    CASE instr(rest, '/') WHEN 0 THEN 999 ELSE instr(rest, '/') END,
    CASE instr(rest, ' ') WHEN 0 THEN 999 ELSE instr(rest, ' ') END,
    CASE instr(rest, '"') WHEN 0 THEN 999 ELSE instr(rest, '"') END,
    CASE instr(rest, '\') WHEN 0 THEN 999 ELSE instr(rest, '\') END,
    CASE instr(rest, char(59)) WHEN 0 THEN 999 ELSE instr(rest, char(59)) END,
    CASE instr(rest, '`') WHEN 0 THEN 999 ELSE instr(rest, '`') END,
    CASE instr(rest, '''') WHEN 0 THEN 999 ELSE instr(rest, '''') END,
    CASE instr(rest, ')') WHEN 0 THEN 999 ELSE instr(rest, ')') END,
    CASE instr(rest, '*') WHEN 0 THEN 999 ELSE instr(rest, '*') END,
    CASE instr(rest, '$') WHEN 0 THEN 999 ELSE instr(rest, '$') END,
    CASE instr(rest, ',') WHEN 0 THEN 999 ELSE instr(rest, ',') END,
    CASE instr(rest, '|') WHEN 0 THEN 999 ELSE instr(rest, '|') END
  ) - 1) AS name
  FROM occ
)
SELECT name, max(own) AS mine, max(NOT own) AS shared
FROM names
WHERE name <> '' AND name NOT LIKE '<%'
GROUP BY name
HAVING mine = 1
ORDER BY shared, name
