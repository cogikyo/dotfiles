const session = "SESSION_ID";
const sql = (query, ...params) => tools.opencode.sessions({ query: "sql", sql: query, params, limit: 1000 });

const rows = [];
for (let page = 0; page < 20; page++) {
  const batch = await sql(
    `SELECT seq, id, type, time_created AS at, length(json_extract(data, '$.text')) AS chars,
       json_extract(data, '$.model.id') AS model, json_extract(data, '$.reason') AS reason,
       json_extract(data, '$.status') AS status, json_extract(data, '$.tokens.output') AS output,
       json_extract(data, '$.tokens.input') + json_extract(data, '$.tokens.output')
         + json_extract(data, '$.tokens.reasoning') + json_extract(data, '$.tokens.cache.read')
         + json_extract(data, '$.tokens.cache.write') AS tokens
     FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq`,
    session,
    rows.at(-1)?.seq ?? -1,
  );
  rows.push(...batch.rows);
  if (batch.rows.length < 1000) break;
}

const label = (tokens) => `${(tokens / 1000).toFixed(1)}K`;
const time = (row) => new Date(row.at).toISOString().slice(5, 16).replace("T", " ");
const steps = rows.filter((row) => row.type === "assistant" && row.tokens > 0);
if (!steps.length) return "";
const moves = steps.slice(1).map((step, i) => {
  const last = steps[i];
  const between = rows.filter((row) => row.seq > last.seq && row.seq < step.seq);
  return {
    last,
    step,
    between,
    delta: step.tokens - last.tokens,
    compacted: between.filter((row) => row.type === "compaction"),
  };
});
const span = ({ last, step }) =>
  `${label(last.tokens)} -> ${label(step.tokens)}, seq ${last.seq} -> ${step.seq}, ${time(step)}${last.model === step.model ? "" : `, ${last.model} -> ${step.model}`}`;

const jumps = moves
  .filter((move) => move.delta > 0 && !move.compacted.length)
  .toSorted((a, b) => b.delta - a.delta)
  .slice(0, 8);
const calls = await sql(
  `SELECT message_id AS id, ordinal, json_extract(data, '$.name') AS name,
     substr(json_extract(data, '$.state.input'), 1, 100) AS input,
     (SELECT sum(length(json_extract(value, '$.text'))) FROM json_each(data, '$.state.content')) AS chars,
     (SELECT count(*) FROM json_each(data, '$.state.content') WHERE json_extract(value, '$.type') = 'file') AS files
   FROM session_part WHERE type = 'tool' AND message_id IN (SELECT value FROM json_each(?)) ORDER BY ordinal`,
  JSON.stringify(jumps.map((jump) => jump.last.id)),
);
const cause = ({ last, step, between }) => [
  ...calls.rows
    .filter((call) => call.id === last.id)
    .toSorted((a, b) => (b.chars ?? 0) - (a.chars ?? 0))
    .slice(0, 4)
    .map(
      (call) =>
        `${call.name} ${call.chars ?? 0} chars${call.files ? ` + ${call.files} files` : ""} [${call.id}#${call.ordinal}] ${call.input}`,
    ),
  ...between.filter((row) => row.chars).map((row) => `${row.type} message ${row.chars} chars [seq ${row.seq}]`),
  `the reply itself ${step.output} tokens`,
];

const peak = Math.max(...steps.map((step) => step.tokens));
const size = Math.ceil(steps.length / 24);
const curve = steps.filter((_, i) => i % size === size - 1 || i === steps.length - 1);
return [
  `${session}: ${steps.length} steps, peak ${label(peak)}, last ${label(steps.at(-1).tokens)}; times are UTC`,
  "\nSize over time",
  ...curve.map(
    (step) =>
      `${time(step)} seq ${step.seq} ${"█".repeat(Math.round((step.tokens / peak) * 40))} ${label(step.tokens)}`,
  ),
  "\nLargest jumps, with what arrived before each",
  ...jumps.flatMap((jump) => [`+${label(jump.delta)}: ${span(jump)}`, ...cause(jump).map((line) => `    ${line}`)]),
  "\nCompactions",
  ...moves.flatMap((move) => move.compacted.map((row) => `${row.reason} ${row.status}: ${span(move)}`)),
  "\nOther drops",
  ...moves
    .filter((move) => move.delta < 0 && !move.compacted.length)
    .map((move) => `${label(move.delta)}: ${span(move)}`),
].join("\n");
