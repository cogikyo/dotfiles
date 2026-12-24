import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { running } from "../run/state.ts";
import type { Query } from "./server.ts";
import { retag, tag, title } from "./tags.ts";

const excerpt = 800;
const ceiling = 50_000;
const sizes: Partial<Record<Query["query"], Record<string, number>>> = { tools: { input: 160 } };
const store = `s_${crypto.randomUUID().replaceAll("-", "")}`;
const filters: Record<string, string> = {
  session_v2: "id",
  session_message: "session_id",
  session_part: "session_id",
  session_inbox: "session_id",
  event_sequence: "aggregate_id",
};
const tables = [...Object.keys(filters), "project", "automation", "kv"];
export const readable = [...tables, "sqlite_schema"].join(", ");
const huge: Record<string, string> = { session_message: "m", session_part: "p" };
const scans = new Set(["Last", "Count"]);
const seeks = new Set(["SeekGE", "SeekGT", "SeekLE", "SeekLT"]);
const bounds = new Set(["IdxGE", "IdxGT", "IdxLE", "IdxLT"]);
const fixedErrors = new Set(["malformed JSON", "integer overflow", "string or blob too big", "database is locked"]);
const harness = ["synthetic", "system", "skill", "compaction"];
const marker = "[hidden by refusals]";
const hint = (table: string) =>
  `${table} is huge, so filter it by the indexed session_id, such as ${huge[table]}.session_id = ? or ${huge[table]}.session_id IN (SELECT id FROM session_v2 WHERE …), or use opencode-db --scan`;

/** SQL for one message's content as a JSON array: split `session_part` rows, then inline items, as withParts() in packages/core/src/session/history.ts orders them. */
export const content = (message: string) => `(
  SELECT json_group_array(json(item.data) ORDER BY item.inline, item.position) FROM (
    SELECT 0 AS inline, ordinal AS position, data FROM session_part WHERE message_id = ${message}.id
    UNION ALL
    SELECT 1, key, value FROM json_each(${message}.data, '$.content') WHERE json_type(${message}.data, '$.content') = 'array'
  ) AS item)`;

const notice = (attributes: string, body: string) =>
  `'<background-result ${attributes}>\n${body}\n</background-result>'`;

export const lost = (type: string, data: string) => `coalesce(${type} = 'synthetic'
  AND ${data} ->> '$.metadata.state' = 'cancelled'
  AND ${data} ->> '$.text' = CASE ${data} ->> '$.metadata.source'
    WHEN 'shell' THEN printf(${notice('kind="shell" id="%s" state="cancelled" command="%s"', "Command cancelled because the server restarted")},
      ${data} ->> '$.metadata.jobID', ${data} ->> '$.description')
    WHEN 'codemode' THEN printf(${notice('kind="codemode" id="%s" state="cancelled"', "Interrupted by server restart.")},
      ${data} ->> '$.metadata.jobID')
    WHEN 'generate_image' THEN printf(${notice('kind="image" id="%s" state="cancelled"', "Image request for %s was cancelled because the server restarted.")},
      ${data} ->> '$.metadata.jobID', ${data} ->> '$.metadata.path')
  END, 0)`;

export const activity = (session: string, schema = "main") => ({
  busy: `coalesce(${session}.time_busy, -1) > coalesce(${session}.time_idle, -1)`,
  suspended: `${session}.time_suspended IS NOT NULL`,
  compacting: `${session}.time_compacting IS NOT NULL`,
  inbox: `${schema}.session_inbox WHERE session_id = ${session}.id AND (${session}.doorbell OR NOT ${lost("type", "payload")})`,
  jobs: `${schema}.job WHERE session_id = ${session}.id AND status = 'running'`,
});

const kinds = (label: string, column: string, known: string[], from: string) =>
  `(SELECT group_concat(DISTINCT reason ORDER BY reason) FROM (SELECT '${label} ' ||
    iif(${column} IN (${list(known)}), ${column}, 'other') AS reason FROM ${from}))`;

export function reasons(session: string, schema: string) {
  const is = activity(session, schema);
  const runs = list(running().map((run) => run.sessionID));
  return `concat_ws(',', iif(${is.busy}, 'busy'), iif(${is.suspended}, 'suspended'),
    iif(${is.compacting}, 'compacting'), iif(${session}.id IN (${runs}), 'run'),
    ${kinds("queued", "type", ["user", "synthetic", "compaction", "move"], is.inbox)},
    ${kinds("job", "kind", ["shell", "subagent", "image", "video", "codemode"], is.jobs)})`;
}

export type Row = Record<string, unknown>;
export type Reader = (db: Database, args: Query, raw: string) => Row[];
type Op = { opcode: string; p1: number; p2: number; p3: number; p4: unknown };
type Cursor = { table: string; keyed: boolean };

class Slice {
  constructor(
    readonly text: string,
    readonly from: number,
  ) {}
}

const queries: Record<Exclude<Query["query"], "idle">, Reader> = {
  list: (db, args) =>
    db
      .query<Row, SQLQueryBindings[]>(
        `SELECT id, parent_id AS parent, agent, title, directory, time_created AS created, time_updated AS updated
         FROM session_v2
         WHERE (parent_id = ?1 OR ?1 IS NULL AND (?2 = 1 OR parent_id IS NULL))
           AND (?3 IS NULL OR directory = ?3)
           AND (?4 IS NULL OR agent = ?4)
           AND (?5 IS NULL OR time_updated >= ?5)
           AND (?6 IS NULL OR time_updated <= ?6)
         ORDER BY time_updated DESC
         LIMIT ?7 OFFSET ?8`,
      )
      .all(
        args.parent ?? null,
        args.nested ? 1 : 0,
        args.directory ?? null,
        args.agent ?? null,
        time(args.since, "since"),
        time(args.until, "until"),
        args.limit,
        args.offset ?? 0,
      ),
  text: excerpts,
  reasoning: excerpts,
  tools: (db, args) =>
    db
      .query<Row, SQLQueryBindings[]>(
        `SELECT m.id || '#' || c.key AS id,
                coalesce(json_extract(c.value, '$.time.created'), m.time_created) AS created,
                json_extract(c.value, '$.name') AS tool,
                json_extract(c.value, '$.state.status') AS status,
                json_extract(c.value, '$.state.input') AS input
         FROM session_message AS m, json_each(${content("m")}) AS c
         WHERE m.session_id = ?1
           AND m.type = 'assistant'
           AND json_extract(c.value, '$.type') = 'tool'
           AND (?2 IS NULL OR json_extract(c.value, '$.name') = ?2)
         ORDER BY m.seq, c.key
         LIMIT ?3 OFFSET ?4`,
      )
      .all(required(args.session, "session"), args.tool ?? null, args.limit, args.offset ?? 0),
  part: (db, args) => {
    const address = required(args.part, "part");
    const [id, index] = address.split("#");
    if (index !== undefined && !/^\d+$/u.test(index))
      throw new Error("part must be a message ID, optionally followed by #<content index>");
    const row = db
      .query<Row & { item: string | null; items: number | null }, SQLQueryBindings[]>(
        `SELECT m.session_id AS session, m.type AS message, m.time_created AS created,
                iif(?2 IS NULL, m.data, json_extract(${content("m")}, ?2)) AS item,
                iif(?2 IS NULL AND m.type = 'assistant', json_array_length(${content("m")}), NULL) AS items
         FROM session_message AS m
         WHERE m.id = ?1 AND (?3 IS NULL OR m.session_id = ?3)`,
      )
      .get(id ?? "", index === undefined ? null : `$[${index}]`, args.session ?? null);
    if (!row?.item) throw new Error(`no part ${address}${args.session ? ` in session ${args.session}` : ""}`);
    const { item, items, ...head } = row;
    if (items !== null)
      throw new Error(`assistant messages hold ${items} content items; address one as <message ID>#<index>`);
    return [{ id: address, ...head, ...detail(JSON.parse(item), index === undefined, args.from ?? 0) }];
  },
  activity: live,
  sql: (db, args) =>
    select(db, required(args.sql, "sql"), [...(args.params ?? [])], false)
      .drop(args.offset ?? 0)
      .take(args.limit)
      .toArray(),
};

function live(db: Database, args: Query) {
  const id = required(args.session, "session");
  if (!db.query("SELECT 1 FROM session_v2 WHERE id = ?1").get(id)) throw new Error(`no session ${id}`);
  return db
    .query<{ id: string; reasons: string }, SQLQueryBindings[]>(
      `WITH RECURSIVE tree(id) AS (
         SELECT ?1 UNION SELECT child.id FROM session_v2 AS child JOIN tree ON child.parent_id = tree.id
       )
       SELECT s.id, ${reasons("s", store)} AS reasons
       FROM tree JOIN session_v2 AS s ON s.id = tree.id
       WHERE reasons != ''
       ORDER BY s.id != ?1, s.time_created, s.id
       LIMIT ?2 OFFSET ?3`,
    )
    .all(id, args.limit, args.offset ?? 0)
    .map((row) => ({ id: row.id, reasons: row.reasons.split(",") }));
}

function excerpts(db: Database, args: Query) {
  return db
    .query<Row, SQLQueryBindings[]>(
      `WITH items AS (
         SELECT m.id || '#' || c.key AS id, m.seq, c.key AS position, 'assistant' AS role, m.type,
                m.time_created AS created, json_extract(c.value, '$.text') AS text
         FROM session_message AS m, json_each(${content("m")}) AS c
         WHERE m.session_id = ?1 AND m.type = 'assistant' AND json_extract(c.value, '$.type') = ?2
         UNION ALL
         SELECT id, seq, -1, iif(type = 'compaction', 'assistant', 'user'), type,
                time_created, coalesce(json_extract(data, '$.text'), json_extract(data, '$.summary'))
         FROM session_message
         WHERE ?2 = 'text' AND session_id = ?1
           AND (type = 'user' OR ?4 = 1 AND type IN (${harness.map((type) => `'${type}'`).join(", ")}))
       )
       SELECT id, role, type, created, length(text) AS length, text
       FROM items
       WHERE length(text) > 0
         AND (?3 IS NULL OR role = ?3)
         AND (?5 IS NULL OR instr(lower(text), lower(?5)) > 0)
       ORDER BY seq, position
       LIMIT ?6 OFFSET ?7`,
    )
    .all(
      required(args.session, "session"),
      args.query,
      args.role ?? null,
      args.synthetic ? 1 : 0,
      args.match ?? null,
      args.limit,
      args.offset ?? 0,
    );
}

type Content = { type: string; text?: string; name?: string; mime?: string };
type Item = {
  type?: string;
  name?: string;
  text?: string;
  summary?: string;
  state?: { status?: string; input?: unknown; content?: Content[]; error?: { message?: string } };
};

function detail(item: Item, whole: boolean, from: number) {
  const output =
    item.type === "tool"
      ? (item.state?.content ?? [])
          .map((entry) => (entry.type === "text" ? (entry.text ?? "") : `[file ${entry.name ?? entry.mime}]`))
          .join("\n")
      : (item.text ?? item.summary ?? "");
  const { status, input, error } = item.state ?? {};
  return {
    type: whole ? undefined : item.type,
    tool: item.name,
    status,
    input: input === undefined ? undefined : JSON.stringify(input),
    length: output.length,
    output: new Slice(output, from),
    error: error ? (error.message ?? JSON.stringify(error)) : undefined,
  };
}

function rowError(error: unknown) {
  if (error instanceof Error && fixedErrors.has(error.message)) return new Error(error.message);
  return new Error("query failed while reading rows; check expressions such as JSON paths built from column values");
}

function* select(db: Database, source: string, params: SQLQueryBindings[], scan: boolean) {
  const sql = source.trim().replace(/;\s*$/u, "");
  if (!/^(select|with)\b/iu.test(sql)) throw new Error("sql must be one SELECT or WITH statement");
  if (sql.includes(";")) throw new Error("sql must be one statement; bind values that contain `;` through params");
  if (sql.toLowerCase().includes(store)) throw new Error("sql must not name the attached database");
  const plan = db.query<Op, SQLQueryBindings[]>(`EXPLAIN ${sql}`);
  if (plan.paramsCount !== params.length)
    throw new Error(`sql expects ${plan.paramsCount} values, got ${params.length}`);
  const ops = plan.all(...params);
  const cursors = inspect(db, ops);
  if (!scan) guardScans(ops, cursors);
  const statement = db.query<Row, SQLQueryBindings[]>(sql);
  try {
    yield* statement.iterate(...params);
  } catch (error) {
    throw rowError(error);
  }
}

function inspect(db: Database, ops: Op[]) {
  const attached = db
    .query<{ seq: number; name: string }, []>("PRAGMA database_list")
    .all()
    .find((row) => row.name === store)?.seq;
  const roots = new Map(
    db
      .query<{ rootpage: number; tbl_name: string; lead: string | null }, []>(
        `SELECT rootpage, tbl_name, (SELECT name FROM pragma_index_info(s.name, '${store}') WHERE seqno = 0) AS lead
         FROM ${store}.sqlite_schema AS s WHERE rootpage > 0 AND tbl_name IN (${list(tables)})`,
      )
      .all()
      .map((row) => [
        row.rootpage,
        { table: row.tbl_name, keyed: row.lead !== null && row.lead === filters[row.tbl_name] },
      ]),
  );
  const json = jsonTables(db);
  const opened = new Map<number, Cursor>();
  for (const op of ops) {
    if (op.opcode === "OpenWrite") throw new Error("sql must not write");
    if (op.opcode === "VOpen" && !json.has(op.p4))
      throw new Error("sql may use only json_each and json_tree as virtual tables or table-valued functions");
    if (op.opcode !== "OpenRead" && op.opcode !== "ReopenIdx") continue;
    if (op.p3 === 0) continue;
    const cursor = op.p3 === attached ? roots.get(op.p2) : undefined;
    if (!cursor) throw new Error(`sql may read only ${readable}; it reads root page ${String(op.p2)}`);
    if (cursor.table in huge) opened.set(op.p1, cursor);
  }
  return opened;
}

function jsonTables(db: Database) {
  return new Set(
    ["json_each", "json_tree"].flatMap((name) =>
      db
        .query<Op, []>(`EXPLAIN SELECT * FROM ${name}('[]')`)
        .all()
        .filter((op) => op.opcode === "VOpen")
        .map((op) => op.p4),
    ),
  );
}

function guardScans(ops: Op[], cursors: Map<number, Cursor>) {
  const ephemeral = new Set(ops.filter((op) => op.opcode === "OpenEphemeral").map((op) => op.p1));
  const seen = new Map<number, Set<string>>();
  for (const [index, op] of ops.entries()) {
    const cursor = cursors.get(op.p1);
    if (!cursor) continue;
    if (scans.has(op.opcode)) throw new Error(`sql scans ${cursor.table} (${op.opcode}); ${hint(cursor.table)}`);
    const codes = seen.get(op.p1) ?? new Set<string>();
    seen.set(op.p1, codes.add(op.opcode));
    if (op.opcode === "Column" && op.p2 === 0 && cursor.keyed && member(ops.slice(index + 1), op.p3, ephemeral))
      codes.add("session");
  }
  for (const [cursor, codes] of seen) {
    const problem = unbounded(codes);
    const table = cursors.get(cursor)?.table ?? "";
    if (problem) throw new Error(`sql ${problem} ${table}; ${hint(table)}`);
  }
}

function unbounded(codes: Set<string>) {
  const has = (set: Set<string>) => set.values().some((code) => codes.has(code));
  // Skip-scans rewind the index; only accept them with a session_id membership check.
  if (codes.has("Rewind") && !codes.has("SeekGT")) return "scans (Rewind)";
  if (codes.has("Rewind") && !codes.has("session")) return "reads a range of every session in";
  if (has(seeks) && !has(bounds)) return "reads an open-ended range of";
  return undefined;
}

function member(next: Op[], register: number, sets: Set<number>) {
  const test = next.find((op) => op.opcode !== "Affinity" && op.opcode !== "Filter");
  return test?.opcode === "NotFound" && test.p3 === register && sets.has(test.p1);
}

function clip(value: unknown, size: number) {
  return typeof value === "string" && value.length > size ? `${value.slice(0, size)}…` : value;
}

function shape(row: Row, redact: (text: string) => string) {
  // Redact before clipping or paging, which could split a hidden title and prevent a match.
  const open = (value: unknown) =>
    value instanceof Slice ? redact(value.text).slice(value.from) : typeof value === "string" ? redact(value) : value;
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, stamp(name, clip(open(value), ceiling))]),
  );
}

function required(value: string | undefined, name: string) {
  if (!value) throw new Error(`${name} is required for this query`);
  return value;
}

function time(value: string | undefined, name: string) {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`${name} must be an ISO 8601 time`);
  return ms;
}

export function render(rows: Row[], hidden: number, size: Record<string, number> = {}) {
  const cut = (row: Row) =>
    Object.fromEntries(Object.entries(row).map(([name, value]) => [name, clip(value, size[name] ?? excerpt)]));
  const body = rows.length === 0 ? "no rows" : rows.map((row) => JSON.stringify(cut(row))).join("\n");
  return hidden ? `${body}\n(${hidden} sessions hidden by the refusals flag)` : body;
}

function encode(text: string) {
  return JSON.stringify(text).slice(1, -1);
}

function redactor(titles: string[]) {
  const forms = [...new Set(titles.flatMap((text) => [text, encode(text), encode(encode(text))]))].toSorted(
    (a, b) => b.length - a.length,
  );
  if (!forms.length) return (text: string) => text;
  const pattern = new RegExp(forms.map((form) => RegExp.escape(form)).join("|"), "gu");
  return (text: string) => text.replace(pattern, marker);
}

function specific(text: string) {
  return text.length >= 10 && text.trim().split(/\s+/u).length >= 2;
}

function list(values: Iterable<string>) {
  return [...values].map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

export type Link = { id: string; parent: string | null; fork: string | null; title: string | null };

export const flagged = (link: Link) => !!tag(link.title ?? undefined)?.flags.includes("refusals");

export function below(links: readonly Pick<Link, "id" | "parent" | "fork">[], roots: Iterable<string>) {
  const found = new Set(roots);
  const children = Map.groupBy(
    links.flatMap(({ id, parent, fork }) => [parent, fork].map((source) => ({ source, id }))),
    (edge) => edge.source,
  );
  for (const id of found) for (const child of children.get(id) ?? []) found.add(child.id);
  return found;
}

export const conceal = (sessions: readonly Link[]) =>
  below(
    sessions,
    sessions.filter(flagged).map(({ id }) => id),
  );

function visibility(db: Database, table: string, hidden: Set<string>) {
  const column = filters[table];
  if (column && hidden.size) return ` WHERE ${column} NOT IN (${list(hidden)})`;
  if (table !== "kv" && table !== "automation") return "";
  const conditions = [];
  if (table === "kv") {
    const id = "substr(key, 8, instr(substr(key, 8), ':') - 1)";
    conditions.push(
      `key GLOB 'plugin:*:*' AND length(${id}) > 0 AND length(${id}) % 4 = 0 AND ${id} NOT GLOB '*[^0-9a-f]*'`,
    );
  }
  if (hidden.size) {
    const columns = table === "kv" ? ["key", "value"] : db.query("SELECT * FROM main.automation").columnNames;
    const mentions = columns.map((name) => `instr(${table}."${name.replaceAll('"', '""')}", h.value)`).join(" OR ");
    conditions.push(`NOT EXISTS (SELECT 1 FROM json_each(${list([JSON.stringify([...hidden])])}) h WHERE ${mentions})`);
  }
  return conditions.length ? ` WHERE ${conditions.join(" AND ")} LIMIT -1 OFFSET 0` : "";
}

function shield(db: Database, path: string) {
  db.run(`ATTACH DATABASE ?1 AS ${store}`, [`file:${path}?mode=ro`]);
  db.run("BEGIN");
  const schema = db
    .query<{ type: string; tbl_name: string; sql: string }, []>(
      `SELECT type, tbl_name, sql FROM ${store}.sqlite_schema WHERE type IN ('table', 'index') AND sql IS NOT NULL AND tbl_name IN (${list(tables)})`,
    )
    .all();
  for (const { sql } of schema) db.run(sql);
  const sessions = db
    .query<Link & { created: number }, []>(
      `SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_created AS created FROM ${store}.session_v2`,
    )
    .all();
  const hidden = conceal(sessions);
  for (const { type, tbl_name: table } of schema) {
    if (type !== "table") continue;
    db.run(`CREATE TEMP VIEW ${table} AS SELECT * FROM ${store}.${table}${visibility(db, table, hidden)}`);
  }
  const titles = sessions.flatMap((session) => {
    if (!hidden.has(session.id) || !session.title) return [];
    const plain = retag(session.title, { flags: [] });
    const generic = !specific(plain) || plain === title({ time: { created: session.created } });
    return generic ? [session.title].filter((text) => text !== plain) : [session.title, plain];
  });
  return { hidden, redact: redactor(titles) };
}

function refuse(db: Database, hidden: Set<string>, args: Query) {
  for (const id of [args.session, args.parent])
    if (id && hidden.has(id)) throw new Error(`session ${id} is hidden from agents by the refusals flag`);
  if (args.query !== "part" || !args.part) return;
  const owner = db
    .query<{ session: string }, [string]>(`SELECT session_id AS session FROM ${store}.session_message WHERE id = ?1`)
    .get(args.part.split("#")[0] ?? "");
  if (owner && hidden.has(owner.session))
    throw new Error(`part ${args.part} belongs to a session hidden from agents by the refusals flag`);
}

function stamp(name: string, value: unknown) {
  return (name === "created" || name === "updated") && typeof value === "number"
    ? new Date(value).toISOString()
    : value;
}

function guarded<T>(path: string, read: (db: Database, hidden: Set<string>, redact: (text: string) => string) => T) {
  const db = new Database(":memory:", constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_URI);
  try {
    db.run("PRAGMA busy_timeout=200");
    const { hidden, redact } = shield(db, path);
    try {
      db.run("PRAGMA query_only=ON");
      return read(db, hidden, redact);
    } catch (error) {
      throw new Error(redact(error instanceof Error ? error.message : String(error)), { cause: error });
    }
  } finally {
    db.close();
  }
}

export function run(path: string, args: Query, read: Reader) {
  return guarded(path, (db, hidden, redact) => {
    refuse(db, hidden, args);
    const rows = read(db, args, store).map((row) => shape(row, redact));
    return { rows, hidden: hidden.size, content: render(rows, hidden.size, sizes[args.query]) };
  });
}

export function stream(path: string, sql: string, params: string[], scan: boolean) {
  guarded(path, (db, _hidden, redact) => {
    for (const row of select(db, sql, params, scan)) {
      const fields = Object.entries(row).map(([name, value]) => [
        redact(name),
        typeof value === "string" ? redact(value) : value,
      ]);
      try {
        writeFileSync(1, JSON.stringify(Object.fromEntries(fields)) + "\n");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EPIPE") return;
        throw error;
      }
    }
  });
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (!path) throw new Error("usage: query.ts <opencode.db> < query.json");
    const args: Query = JSON.parse(await Bun.stdin.text());
    const read = args.query === "idle" ? (await import("./idle.ts")).scan : queries[args.query];
    process.stdout.write(JSON.stringify(run(path, args, read)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
