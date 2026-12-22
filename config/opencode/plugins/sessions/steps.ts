import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { opened } from "../mail/store.ts";
import { syncGrok } from "./grok.ts";
import type { Link } from "./query.ts";
import { ProviderID, type Tokens } from "./rpc.ts";

export const stepsFile = path.join(
  process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
  "opencode",
  "steps.db",
);

const version = 2;
const hour = 3_600_000;
const day = 24 * hour;
const budget = 4_000;
const sweep = 2_000;
const unfinished = -1;

export type Session = Link & {
  created: number;
  updated: number;
  archived: number | null;
  closed: unknown;
  seq: number | null;
};

export type Row = Tokens & {
  source: "opencode" | "grok";
  session: string;
  updated: number;
  created: number;
  completed: number | null;
  streamed: number | null;
  tool: number | null;
  inline_tool: number | null;
  provider: string;
  model: string | null;
  cost_usd: number;
  coverage: ReturnType<typeof coverage>;
  recovered_output: number;
  recovered_reasoning: number;
  recovered_cache_read: number;
};

type Listed = { id: string; position: number; updated: number; tool: number | null };
type Cursor = { id: string; seq: number | null; updated: number; checked: number };
type Counts = { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
type Data = {
  model?: { providerID?: unknown; id?: unknown };
  tokens?: Counts;
  native?: { usage?: Counts };
  cost?: unknown;
  finish?: string;
  time?: { streamed?: unknown; completed?: unknown };
  content?: { type?: string; time?: { created?: unknown } }[];
};

const columns = [
  "source",
  "session",
  "updated",
  "created",
  "completed",
  "streamed",
  "tool",
  "inline_tool",
  "provider",
  "model",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost_usd",
  "coverage",
  "recovered_output",
  "recovered_reasoning",
  "recovered_cache_read",
] as const satisfies (keyof Row)[];
const stored = ["id", "position", ...columns];

const late = `completed >= created + ${hour}`;

const schema = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, seq INTEGER, updated INTEGER NOT NULL, checked INTEGER NOT NULL)
    WITHOUT ROWID;
  CREATE TABLE steps (
    id TEXT NOT NULL, session TEXT NOT NULL, position INTEGER NOT NULL, updated INTEGER NOT NULL,
    created INTEGER NOT NULL, completed INTEGER, streamed INTEGER, tool INTEGER, inline_tool INTEGER,
    provider TEXT NOT NULL, model TEXT,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL,
    coverage TEXT NOT NULL, recovered_output INTEGER NOT NULL, recovered_reasoning INTEGER NOT NULL,
    recovered_cache_read INTEGER NOT NULL,
    PRIMARY KEY (created, position, id)
  ) WITHOUT ROWID;
  CREATE INDEX steps_session ON steps (session, id, updated, tool);
  CREATE INDEX steps_open ON steps (completed) WHERE completed IS NULL OR ${late};`;

export class StepTableError extends Error {}
export class Building extends StepTableError {}

function upgrade(table: Database) {
  const { user_version: previous } = table.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (previous === version) return;
  if (previous > version)
    throw new StepTableError(`steps.db version ${previous} is newer than supported version ${version}`);
  if (previous === 0) table.run(schema);
  if (previous < 2)
    table.run(`
    ALTER TABLE steps ADD COLUMN source TEXT NOT NULL DEFAULT 'opencode';
    CREATE TABLE grok_files (session TEXT PRIMARY KEY, stamp TEXT NOT NULL) WITHOUT ROWID;
    UPDATE steps SET coverage = 'unreported' WHERE provider = 'cursor' AND completed IS NOT NULL
      AND input_tokens = 0 AND output_tokens = 0 AND reasoning_tokens = 0
      AND cache_read_tokens = 0 AND cache_write_tokens = 0;
    PRAGMA user_version = 2;`);
}

const links = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_created AS created, time_updated AS updated,
    time_archived AS archived, iif(json_valid(metadata), json_extract(metadata, '$.closed'), NULL) AS closed, seq
  FROM session_v2 LEFT JOIN event_sequence ON aggregate_id = id`;

const listed = (where: string) => `
  SELECT rowid AS position, id, time_updated AS updated,
    iif(?2, (SELECT min(time_created) FROM session_part WHERE message_id = m.id AND type = 'tool'), NULL) AS tool
  FROM session_message AS m WHERE ${where} AND type = 'assistant'`;

const valid = Schema.is(ProviderID);

const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

const whole = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

export const native = (provider: string) => provider === "agy" || provider === "gemini";

function reported(provider: unknown, usage: Counts) {
  const counts = [usage.input, usage.output, usage.reasoning, usage.cache?.read, usage.cache?.write];
  if (provider === "cursor") return counts.some(amount);
  return counts.some((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
}

function coverage(data: Data, usage: Counts, own: boolean) {
  if (reported(data.model?.providerID, usage)) return "reported";
  if (own && data.finish === "tool-calls") return "deferred";
  if (data.time && !data.time.completed && !data.finish) return "deferred";
  if (own && !data.native?.usage && data.finish === "stop" && Number.isSafeInteger(data.time?.completed))
    return "recovered";
  return "unreported";
}

function inlineTool(content: Data["content"]) {
  let first: number | null = null;
  for (const { type, time } of content ?? []) {
    if (type !== "tool") continue;
    const created = typeof time?.created === "number" ? time.created : -1;
    first = Math.min(first ?? created, created);
  }
  return first;
}

const tokens = ({ input, output, reasoning, cache }: Counts): Tokens => ({
  input_tokens: amount(input),
  output_tokens: amount(output),
  reasoning_tokens: amount(reasoning),
  cache_read_tokens: amount(cache?.read),
  cache_write_tokens: amount(cache?.write),
});

function parse(text: string) {
  let data: Data | null;
  try {
    data = JSON.parse(text);
  } catch {
    return;
  }
  const provider = data?.model?.providerID;
  if (!data || !valid(provider)) return;
  const own = native(provider);
  const usage = (own ? data.native?.usage : data.tokens) ?? {};
  const covered = coverage(data, usage, own);
  const recovered = tokens((covered === "recovered" && data.tokens) || {});
  return {
    provider,
    model: typeof data.model?.id === "string" ? data.model.id : null,
    completed: whole(data.time?.completed),
    streamed: whole(data.time?.streamed),
    inline_tool: inlineTool(data.content),
    ...tokens(usage),
    cost_usd: amount(data.cost),
    coverage: covered,
    recovered_output: recovered.output_tokens,
    recovered_reasoning: recovered.reasoning_tokens,
    recovered_cache_read: recovered.cache_read_tokens,
  };
}

function connect(file: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  const table = new Database(file, { strict: true });
  table.run(`PRAGMA busy_timeout = ${budget}`);
  return table;
}

function writer(source: Database, table: Database, deadline: number) {
  const message = source.query<{ created: number; data: string }, [number]>(
    "SELECT time_created AS created, data FROM session_message WHERE rowid = ?1",
  );
  const byID = source.query<Listed, [string, boolean, string]>(listed("id = ?1 AND session_id = ?3"));
  const bySession = source.query<Listed, [string, boolean]>(listed("session_id = ?1"));
  const known = table.query<Listed, [string]>(
    "SELECT id, position, updated, tool FROM steps WHERE source = 'opencode' AND session = ?1",
  );
  const remove = table.query("DELETE FROM steps WHERE source = 'opencode' AND session = ?1 AND id = ?2");
  const insert = table.query(
    `INSERT OR REPLACE INTO steps (${stored.join()}) VALUES (${stored.map((name) => `$${name}`).join()})`,
  );
  function replace(session: string, step: Listed) {
    remove.run(session, step.id);
    const { created, data } = message.get(step.position)!;
    const parsed = parse(data);
    if (parsed) insert.run({ ...step, ...parsed, source: "opencode", session, created });
    return parsed !== undefined;
  }
  return {
    refresh: (session: string, id: string, root: boolean) => {
      const step = byID.get(id, root, session);
      if (step) replace(session, step);
      else remove.run(session, id);
    },
    compare: (session: string, root: boolean) => {
      const old = new Map(known.all(session).map((step) => [step.id, step]));
      const steps = bySession.all(session, root);
      let progress = false;
      for (const step of steps) {
        const had = old.get(step.id);
        old.delete(step.id);
        if (had?.updated === step.updated && had.position === step.position && had.tool === step.tool) continue;
        if (progress && performance.now() > deadline) return;
        progress = replace(session, step) || progress;
      }
      for (const id of old.keys()) remove.run(session, id);
      return steps.length;
    },
  };
}

type Run = { source: Database; table: Database; sessions: Session[]; now: number; deadline: number };

function update({ source, table, sessions, now, deadline }: Run) {
  const { refresh, compare } = writer(source, table, deadline);
  const roots = new Set(sessions.filter(({ parent }) => parent === null).map(({ id }) => id));
  const open = table.query<{ id: string; session: string }, []>(
    "SELECT id, session FROM steps WHERE source = 'opencode' AND completed IS NULL",
  );
  for (const { id, session } of open.all()) refresh(session, id, roots.has(session));

  const cursors = new Map(
    table
      .query<Cursor, []>("SELECT id, seq, updated, checked FROM sessions")
      .all()
      .map((cursor) => [cursor.id, cursor]),
  );
  const checked = ({ id }: Session) => cursors.get(id)?.checked ?? 0;
  const waiting = sessions.toSorted((a, b) => checked(a) - checked(b));
  const changed: Session[] = [];
  const overdue: Session[] = [];
  for (const session of waiting) {
    const cursor = cursors.get(session.id);
    cursors.delete(session.id);
    if (cursor?.seq !== session.seq || cursor.updated !== session.updated) changed.push(session);
    else if (now - cursor.checked > day) overdue.push(session);
  }
  for (const id of cursors.keys()) {
    table.query("DELETE FROM steps WHERE source = 'opencode' AND session = ?1").run(id);
    table.query("DELETE FROM sessions WHERE id = ?1").run(id);
  }

  const save = table.query("INSERT OR REPLACE INTO sessions (id, seq, updated, checked) VALUES (?1, ?2, ?3, ?4)");
  function check({ id, seq, updated }: Session) {
    const steps = compare(id, roots.has(id));
    save.run(id, steps === undefined ? unfinished : seq, updated, now);
    return steps;
  }
  let left = changed.length;
  for (const session of changed) {
    if (check(session) !== undefined) left--;
    if (performance.now() > deadline) return left;
  }
  let room = sweep;
  for (const session of overdue) {
    if (room <= 0 || performance.now() > deadline) break;
    const steps = check(session);
    if (steps === undefined) return 1;
    room -= steps;
  }
  return 0;
}

type Read<T> = (source: Database, table: Database, sessions: Session[]) => T;

export function current<T>(file: string, steps: string, now: number, read: Read<T>): T {
  const deadline = performance.now() + budget;
  const table = connect(steps);
  const run = table.transaction(() => {
    upgrade(table);
    syncGrok(table);
    return opened(file, (source) => {
      source.run("BEGIN");
      try {
        const sessions = source.query<Session, []>(links).all();
        const left = update({ source, table, sessions, now, deadline });
        if (left) return new Building(`step table still building: ${left} of ${sessions.length} sessions left`);
        return { value: read(source, table, sessions) };
      } finally {
        source.run("ROLLBACK");
      }
    });
  });
  try {
    const result = run.immediate();
    if (result instanceof Building) throw result;
    return result.value;
  } finally {
    table.close();
  }
}

export const started = (table: Database, from: number, to: number) =>
  table
    .query<Row, [number, number]>(
      `SELECT ${columns.join()} FROM steps WHERE created >= ?1 AND created < ?2 ORDER BY created, position`,
    )
    .iterate(from, to);

export function* overlapping(table: Database, from: number, to: number) {
  yield* table
    .query<Row, [number, number]>(
      `SELECT ${columns.join()} FROM steps INDEXED BY steps_open
       WHERE completed > ?1 AND ${late} AND created < ?2 ORDER BY created, position`,
    )
    .iterate(from, from - hour);
  yield* started(table, from - hour, to);
}
