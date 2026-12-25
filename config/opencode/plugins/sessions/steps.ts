import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { opened } from "../mail/store.ts";
import { changes, columns, unfinished, type Changes, type Live } from "./changes.ts";
import { syncGrok } from "./grok.ts";
import { load, watch, type Range } from "./packs.ts";
import { below, conceal } from "./query.ts";
import { ProviderID, type Tokens } from "./rpc.ts";

export const stepsFile = path.join(
  process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
  "opencode",
  "steps.db",
);

export const version = 3;
const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * day;
const budget = 4_000;
const dailyCap = 1_000;
const sweep = 1_000;
const backlog = 100_000;
const chunk = 10_000;
const batch = 100;

type Listing = Live & { archived: number | null; closed: unknown };
export type Session = Listing & { hidden: boolean };

type Coverage = "reported" | "deferred" | "recovered" | "unreported";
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
  coverage: Coverage;
  recovered_output: number;
  recovered_reasoning: number;
  recovered_cache_read: number;
};

type Listed = { id: string; position: number; updated: number };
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

function upgrade(source: Database, table: Database, live: Live[]) {
  const { user_version: previous } = table.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (previous === version) return;
  if (previous > version)
    throw new StepTableError(`steps.db version ${previous} is newer than supported version ${version}`);
  if (previous === 0) table.run(schema);
  if (previous < 2)
    table.run(`
    ALTER TABLE steps ADD COLUMN source TEXT NOT NULL DEFAULT 'opencode';
    CREATE TABLE grok_files (session TEXT PRIMARY KEY, stamp TEXT NOT NULL) WITHOUT ROWID;
    PRAGMA user_version = 2;`);
  addNumbers(source, table, live);
}

function addNumbers(source: Database, table: Database, live: Live[]) {
  table.run(`
    ALTER TABLE steps ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE steps ADD COLUMN removed TEXT;
    ALTER TABLE steps ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN parent TEXT;
    ALTER TABLE sessions ADD COLUMN fork TEXT;
    ALTER TABLE sessions ADD COLUMN since INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN gone INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN hidden INTEGER;
    ALTER TABLE sessions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN first INTEGER;
    CREATE TABLE meta (epoch TEXT NOT NULL, rev INTEGER NOT NULL, behind INTEGER NOT NULL, orphans INTEGER NOT NULL);`);

  const ids = new Set(live.map(({ id }) => id));
  const list = JSON.stringify(Array.from(ids));
  const other = "NOT IN (SELECT value FROM json_each(?1))";
  table.query(`DELETE FROM steps WHERE source = 'opencode' AND session ${other}`).run(list);
  table.query(`DELETE FROM sessions WHERE id ${other}`).run(list);

  const largest = Number.MAX_SAFE_INTEGER;
  const odd = (name: string) => `(typeof(${name}) = 'real' OR ${name} NOT BETWEEN -${largest} AND ${largest}) IS TRUE`;
  const times = ["tool", "inline_tool"];
  const counts = columns.filter((name) => name.endsWith("_tokens") || name.startsWith("recovered_"));
  const fixes = [
    ...times.map((name) => `${name} = iif(${odd(name)}, -1, ${name})`),
    ...counts.map(
      (name) => `${name} = iif(round(${name}) BETWEEN 0 AND ${largest}, CAST(round(${name}) AS INTEGER), 0)`,
    ),
  ];
  table.run(`
    DELETE FROM steps WHERE created <= 0 OR ${odd("created")};
    UPDATE steps SET ${fixes.join()} WHERE ${[...times, ...counts].map(odd).join(" OR ")};
    UPDATE steps SET coverage = 'unreported' WHERE provider = 'cursor' AND completed IS NOT NULL
      AND input_tokens = 0 AND output_tokens = 0 AND reasoning_tokens = 0
      AND cache_read_tokens = 0 AND cache_write_tokens = 0;`);

  const owner = source.query<{ session: string }, [string]>(
    "SELECT session_id AS session FROM session_message WHERE id = ?1",
  );
  const twice = table.query<{ id: string; sessions: string }, []>(
    "SELECT id, json_group_array(session) AS sessions FROM steps GROUP BY id HAVING count(*) > 1",
  );
  const extra = table.query("DELETE FROM steps WHERE session = ?1 AND id = ?2");
  for (const { id, sessions } of twice.all()) {
    const kept = owner.get(id)?.session;
    for (const session of JSON.parse(sessions) as string[]) if (session !== kept) extra.run(session, id);
  }
  table.run(`
    CREATE UNIQUE INDEX steps_id ON steps (id);
    CREATE INDEX steps_rev ON steps (rev);
    CREATE INDEX steps_stale ON steps (id) WHERE stale AND removed IS NULL AND source = 'opencode';`);

  const lost = new Set<string>();
  for (const { parent, fork } of live) for (const id of [parent, fork]) if (id !== null && !ids.has(id)) lost.add(id);
  const doubt = table.query(
    "INSERT INTO sessions (id, updated, checked, flagged, gone, hidden) VALUES (?1, 0, 0, 1, 1, 1)",
  );
  for (const id of lost) doubt.run(id);
  const orphans = below(live, lost).difference(lost).difference(conceal(live)).size;
  table.query("INSERT INTO meta VALUES (?1, 0, 0, ?2)").run(crypto.randomUUID(), orphans);
  table.run("PRAGMA user_version = 3");
}

const links = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_created AS created, time_updated AS updated,
    time_archived AS archived, iif(json_valid(metadata), json_extract(metadata, '$.closed'), NULL) AS closed, seq
  FROM session_v2 LEFT JOIN event_sequence ON aggregate_id = id`;

const listed = (where: string) =>
  `SELECT rowid AS position, id, time_updated AS updated FROM session_message WHERE ${where} AND type = 'assistant'`;

const valid = Schema.is(ProviderID);

const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

const whole = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

const count = (value: unknown) => whole(Math.round(amount(value))) ?? 0;

export const native = (provider: string) => provider === "agy" || provider === "gemini";

function reported(provider: unknown, usage: Counts) {
  const counts = [usage.input, usage.output, usage.reasoning, usage.cache?.read, usage.cache?.write];
  if (provider === "cursor") return counts.some(count);
  return counts.some((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
}

function coverage(data: Data, usage: Counts, own: boolean): Coverage {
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
    const created = whole(time?.created) ?? -1;
    first = Math.min(first ?? created, created);
  }
  return first;
}

const tokens = ({ input, output, reasoning, cache }: Counts): Tokens => ({
  input_tokens: count(input),
  output_tokens: count(output),
  reasoning_tokens: count(reasoning),
  cache_read_tokens: count(cache?.read),
  cache_write_tokens: count(cache?.write),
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

export function connect(file: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  const table = new Database(file, { strict: true });
  table.run(`PRAGMA busy_timeout = ${budget}; PRAGMA synchronous = EXTRA`);
  return table;
}

function reader({ source, table, deadline }: Run, { put, revert }: Changes) {
  const message = source.query<{ created: number; data: string; tool: unknown }, [number, boolean]>(
    `SELECT time_created AS created, data,
       iif(?2, (SELECT min(time_created) FROM session_part WHERE message_id = m.id AND type = 'tool'), NULL) AS tool
     FROM session_message AS m WHERE rowid = ?1`,
  );
  const byID = source.query<Listed, [string, string]>(listed("id = ?1 AND session_id = ?2"));
  const since = source.query<Listed, [string, number]>(listed("session_id = ?1 AND seq > ?2"));
  const bySession = source.query<Listed, [string]>(listed("session_id = ?1"));
  const ids = source.query<{ id: string }, [string]>("SELECT id FROM session_message WHERE session_id = ?1");
  const known = table.query<Listed, [string]>(
    "SELECT id, position, updated FROM steps WHERE source = 'opencode' AND session = ?1 AND removed IS NULL",
  );
  const held = table.query<{ id: string }, [string]>("SELECT id FROM steps WHERE session = ?1");
  const active = table.query("SELECT 1 FROM steps WHERE id = ?1 AND source = 'opencode' AND removed IS NULL");
  function read(session: string, step: Listed, root: boolean) {
    const { created, data, tool: raw } = message.get(step.position, root)!;
    const parsed = parse(data);
    if (parsed && created > 0 && whole(created) !== null) {
      const tool = raw === null ? null : (whole(raw) ?? -1);
      return put({ ...step, ...parsed, source: "opencode", session, created, tool });
    }
    revert(step.id);
    return false;
  }
  return {
    refresh: (session: string, id: string, root: boolean) => {
      const step = byID.get(id, session);
      if (step) read(session, step, root);
      else revert(id);
    },
    intact: (session: string) => {
      const rows = held.all(session);
      if (!rows.length) return false;
      const live = new Set(ids.all(session).map(({ id }) => id));
      return rows.every(({ id }) => live.has(id) || !active.get(id));
    },
    catchup: (session: string, root: boolean, after: number) => {
      const steps = since.all(session, after);
      let progress = false;
      for (const step of steps) {
        if (progress && performance.now() > deadline) return;
        progress = read(session, step, root) || progress;
      }
      return steps.length;
    },
    compare: (session: string, root: boolean) => {
      const old = new Map(known.all(session).map((step) => [step.id, step]));
      const steps = bySession.all(session);
      let progress = false;
      for (const step of steps) {
        const had = old.get(step.id);
        old.delete(step.id);
        if (had?.updated === step.updated && had.position === step.position) continue;
        if (progress && performance.now() > deadline) return;
        progress = read(session, step, root) || progress;
      }
      for (const id of old.keys()) revert(id);
      return steps.length;
    },
  };
}

type Run = { source: Database; table: Database; live: Live[]; now: number; deadline: number };

function update(run: Run, book: Changes) {
  const { table, live, now, deadline } = run;
  const { sessions, vanished } = book;
  const { refresh, intact, catchup, compare } = reader(run, book);
  const expired = () => performance.now() > deadline;
  const roots = new Map(live.map(({ id, parent }) => [id, parent === null]));

  function reread(where: string, limit: number) {
    const steps = table
      .query<{ id: string; session: string }, [number]>(
        `SELECT id, session FROM steps WHERE source = 'opencode' AND removed IS NULL AND ${where} LIMIT ?1`,
      )
      .all(limit)
      .filter(({ session }) => roots.has(session));
    for (const { id, session } of steps) refresh(session, id, roots.get(session)!);
    return steps.length;
  }

  function check({ id, seq, updated }: Live, force = false) {
    const seen = sessions.get(id)!;
    const after = seen.seq;
    const full = force || after === null || after < 0 || seq === null || seq < after || !intact(id);
    const steps = full ? compare(id, roots.get(id)!) : catchup(id, roots.get(id)!, after);
    seen.seq = steps === undefined ? unfinished : seq;
    seen.updated = updated;
    if (full || steps === undefined) seen.checked = now;
    book.save(seen);
    return steps;
  }

  const checked = ({ id }: Live) => sessions.get(id)!.checked;
  const saved = ({ id }: Live) => sessions.get(id)!.updated;
  const settled = (entry: Live) => checked(entry) - entry.updated >= day;

  function daily() {
    for (let room = backlog; room > 0 && !expired(); room -= chunk) if (book.backfill(chunk) < chunk) break;
    let room = sweep;
    while (room > 0 && !expired()) {
      const steps = reread("stale", batch);
      if (!steps) break;
      room -= steps;
    }
    const due = live
      .filter((entry) => now - checked(entry) > (settled(entry) ? week : day))
      .toSorted((a, b) => Number(settled(a)) - Number(settled(b)) || checked(a) - checked(b));
    for (const session of due) {
      if (room <= 0 || budget - (deadline - performance.now()) >= dailyCap) break;
      const steps = check(session, true);
      if (steps === undefined) return 1;
      room -= steps;
    }
    return 0;
  }

  while (vanished.length) {
    book.remove(vanished.pop()!);
    if (expired()) break;
  }
  reread("completed IS NULL", -1);
  const changed = live
    .filter(({ id, seq, updated }) => {
      const seen = sessions.get(id)!;
      return seen.seq !== seq || seen.updated !== updated;
    })
    .toSorted((a, b) => saved(a) - saved(b));
  let left = changed.length;
  for (const session of changed) {
    if (check(session) !== undefined) left--;
    if (expired()) return left;
  }
  return daily();
}

type Read<T> = (source: Database, table: Database, sessions: Session[], deadline: number) => T;

export function current<T>(file: string, steps: string, now: number, read: Read<T>): T {
  const deadline = performance.now() + budget;
  const table = connect(steps);
  const run = table.transaction(() =>
    opened(file, (source) => {
      source.run("BEGIN");
      try {
        const live = source.query<Listing, []>(links).all();
        upgrade(source, table, live);
        watch(table);
        const book = changes(table, live);
        syncGrok(table, book);
        const left = update({ source, table, live, now, deadline }, book);
        book.close(left + book.vanished.length);
        if (left) return new Building(`step table still building: ${left} of ${live.length} sessions left`);
        const sessions = live.map((session) =>
          Object.assign(session, { hidden: book.sessions.get(session.id)!.hidden === 1 }),
        );
        return { value: read(source, table, sessions, deadline) };
      } finally {
        source.run("ROLLBACK");
      }
    }),
  );
  try {
    const result = run.immediate();
    if (result instanceof Building) throw result;
    return result.value;
  } finally {
    table.close();
  }
}

export const started = (table: Database, range: Range) => load(table, range);

export function overlapping(table: Database, { from, to, deadline }: Omit<Range, "now">) {
  const open = table
    .query<Row, [number, number]>(
      `SELECT ${columns.join()} FROM steps INDEXED BY steps_open
       WHERE completed > ?1 AND ${late} AND created < ?2 AND removed IS NULL ORDER BY created, position`,
    )
    .all(from, from - hour);
  const rest = started(table, { from: from - hour, to, now: to, deadline });
  return (function* () {
    yield* open;
    yield* rest;
  })();
}
