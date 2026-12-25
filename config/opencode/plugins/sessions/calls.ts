import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { homedir } from "node:os";
import path from "node:path";
import { opened } from "../mail/store.ts";
import { resend } from "./changes.ts";
import { readStats } from "./stats.ts";
import { connect, stepsFile, StepTableError, version } from "./steps.ts";

const round = 1;
const budget = 30_000;
const limit = 15_000;
const group = 500;
const pause = 100;
const cap = 1_000;

const patterns = { tool: /^[A-Za-z0-9._-]{1,64}$/u, agent: /^[a-z0-9/._-]{1,64}$/u };
const statuses = new Set<unknown>(["streaming", "running", "completed", "error"]);
const shells = new Set<unknown>(["shell", "bash"]);
const work = ["LeadPier", "trend"].map((name) => path.join(homedir(), name, "/"));

const schema = `
  CREATE TABLE calls (
    step TEXT PRIMARY KEY, agent TEXT, list TEXT NOT NULL, total INTEGER NOT NULL, failed INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE call_names (kind TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (kind, name)) WITHOUT ROWID;
  CREATE TABLE call_progress (
    seen INTEGER NOT NULL, reached INTEGER NOT NULL, work INTEGER NOT NULL, round INTEGER NOT NULL, resent TEXT
  );
  CREATE TABLE call_refresh (finished INTEGER NOT NULL, ms INTEGER);
  INSERT INTO call_refresh VALUES (0, NULL);`;

type Progress = { seen: number; reached: number; work: number; round: number; resent: string | null };
export type Refresh = number | "failed";
type Listed = { id: string; session: string; rev: number; due: number };
type Turn = { at: Progress; steps?: Listed[]; again?: string[] };
type Kind = keyof typeof patterns;
type Metadata = { error?: unknown; refused?: unknown; exit?: unknown; signal?: unknown; status?: unknown } | undefined;
type Item = {
  type?: string;
  name?: unknown;
  time?: { created?: unknown; ran?: unknown; completed?: unknown };
  state?: {
    status?: unknown;
    input?: unknown;
    content?: { type?: string; text?: string }[];
    error?: { type?: unknown };
    metadata?: Metadata;
  };
};
type Move = { location?: { directory?: string }; previous?: { location?: { directory?: string } } };
type Step = { id: string; agent: string | null; calls: ReturnType<typeof call>[]; teaches: boolean };

function open(table: Database) {
  const { user_version: found } = table.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (found !== version) throw new StepTableError(`steps.db is version ${found}, but tool calls need ${version}`);
  if (table.query("SELECT 1 FROM sqlite_schema WHERE name = 'calls'").get()) return;
  table.run(schema);
  table.query("INSERT INTO call_progress SELECT rev, rev + 1, 0, ?1, NULL FROM meta").run(round);
}

function planner(table: Database, history: boolean) {
  const list = (range: string) =>
    table.query<Listed, [number]>(
      `SELECT id, session, rev, source = 'opencode' AND completed IS NOT NULL AND removed IS NULL
         AND EXISTS (SELECT 1 FROM sessions WHERE id = steps.session AND hidden = 0 AND since <= steps.created)
         AND NOT EXISTS (SELECT 1 FROM calls WHERE step = id) AS due
       FROM steps WHERE ${range} LIMIT ${group}`,
    );
  const newer = list("rev > ?1 ORDER BY rev");
  const older = list("rev > 0 AND rev < ?1 ORDER BY rev DESC");
  const saved = table.query<{ step: string }, [string]>(
    `SELECT step FROM calls WHERE step > ?1 ORDER BY step LIMIT ${group}`,
  );
  return (at: Progress): Turn | undefined => {
    const fresh = newer.all(at.seen);
    if (fresh.length) return { at: { ...at, seen: fresh.at(-1)!.rev }, steps: fresh };
    if (!history) return;
    if (at.resent !== null) {
      const again = saved.all(at.resent).map(({ step }) => step);
      return { at: { ...at, resent: again.at(-1) ?? null }, again };
    }
    const past = older.all(at.reached);
    if (past.length) return { at: { ...at, reached: past.at(-1)!.rev }, steps: past };
    if (!at.work) return { at: { ...at, work: 1, reached: at.seen + 1 } };
  };
}

const within = (value: unknown, low: number, high: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high ? value : undefined;

const moment = (value: unknown) => within(value, 1, Number.MAX_SAFE_INTEGER);
const size = (value?: number) => within(value, 0, 2 ** 31 - 1);
const text = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

function parse<T extends object>(data: string): Partial<T> {
  try {
    return JSON.parse(data) ?? {};
  } catch {
    return {};
  }
}

function outcome({ name, state }: Item) {
  const { status, error, metadata } = state ?? {};
  if (name === "execute" && status === "completed" && metadata?.error === true)
    return { status: "error", error: "script" };
  if (status === "error") return { status, error: text(error?.type, /^[a-z0-9._-]{1,64}$/u) ?? "other" };
  return { status: statuses.has(status) ? status : "other" };
}

const shell = (metadata: Metadata) => ({
  exit: within(metadata?.exit, -(2 ** 31), 2 ** 31 - 1),
  signal: text(metadata?.signal, /^SIG[A-Z0-9+-]{1,12}$/u),
  background: metadata?.status === "running" || undefined,
});

function written({ time, state }: Item) {
  const input = state?.input;
  if (typeof input === "string") return input.length;
  const json = JSON.stringify(input);
  if (json === "{}" && state?.status === "error" && time?.ran === undefined) return;
  return json?.length;
}

function call(item: Item) {
  const { name, time, state } = item;
  const { content, metadata } = state ?? {};
  return {
    tool: typeof name === "string" ? name : "",
    ...outcome(item),
    created: moment(time?.created),
    ran: moment(time?.ran),
    completed: moment(time?.completed),
    refused: metadata?.refused === "guard" || undefined,
    ...(shells.has(name) && shell(metadata)),
    args: size(written(item)),
    output: Array.isArray(content)
      ? size(content.reduce((total, part) => total + (part.text?.length ?? 0), 0))
      : undefined,
  };
}

function reader(source: Database) {
  const home = source.query<{ directory: string }, [string]>("SELECT directory FROM session_v2 WHERE id = ?1");
  const moves = source.query<{ data: string }, [string]>(
    "SELECT data FROM session_message WHERE session_id = ?1 AND type = 'location-switched'",
  );
  const message = source.query<{ data: string }, [string, string]>(
    "SELECT data FROM session_message WHERE id = ?1 AND session_id = ?2",
  );
  const parts = source.query<{ data: string }, [string]>(
    `SELECT data FROM session_part WHERE message_id = ?1 AND type = 'tool' ORDER BY ordinal LIMIT ${cap}`,
  );
  function working(session: string) {
    const directories = moves.all(session).flatMap(({ data }) => {
      const { location, previous } = parse<Move>(data);
      return [location?.directory, previous?.location?.directory];
    });
    return [home.get(session)?.directory, ...directories].some(
      (directory) =>
        !directory || !path.isAbsolute(directory) || work.some((root) => path.join(directory, "/").startsWith(root)),
    );
  }
  return source.transaction(({ id, session }: Listed, all: boolean): Step | undefined => {
    const teaches = !working(session);
    if (!teaches && !all) return;
    const found = message.get(id, session);
    if (!found) return;
    const { agent, content } = parse<{ agent: unknown; content: Item[] }>(found.data);
    const items = parts.all(id).map(({ data }) => parse<Item>(data));
    const inline = Array.isArray(content) ? content.filter(({ type }) => type === "tool") : [];
    const calls = items.concat(inline).slice(0, cap).map(call);
    return { id, agent: typeof agent === "string" ? agent : null, calls, teaches };
  });
}

function writer(table: Database) {
  const progress = table.query<Progress, []>("SELECT * FROM call_progress");
  const move = table.query(
    `UPDATE call_progress SET seen = $seen, reached = $reached, work = $work, round = $round, resent = $resent`,
  );
  const insert = table.query("INSERT INTO calls (step, agent, list, total, failed) VALUES (?1, ?2, ?3, ?4, ?5)");
  const teach = table.query("INSERT INTO call_names (kind, name) VALUES (?1, ?2)");
  let held = progress.get()!;
  const known = { tool: new Set<string>(), agent: new Set<string>() };
  for (const { kind, name } of table.query<{ kind: Kind; name: string }, []>("SELECT * FROM call_names").all())
    known[kind].add(name);

  function learn(kind: Kind, name: string | null) {
    if (name === null || known[kind].has(name) || !patterns[kind].test(name)) return;
    known[kind].add(name);
    teach.run(kind, name);
  }

  const shown = (kind: Kind, name: string) => (known[kind].has(name) ? name : "other");

  const save = table.transaction((at: Progress, steps: Step[], again: string[]) => {
    if (!Bun.deepEquals(progress.get(), held)) return false;
    for (const { agent, calls, teaches } of steps) {
      const done = teaches ? calls.filter(({ status }) => status === "completed") : [];
      for (const { tool } of done) learn("tool", tool);
      if (done.length) learn("agent", agent);
    }
    for (const { id, agent, calls } of steps) {
      const list = calls.map((entry) => ({ ...entry, tool: shown("tool", entry.tool) }));
      const failed = calls.filter(({ status }) => status === "error").length;
      insert.run(id, agent === null ? null : shown("agent", agent), JSON.stringify(list), list.length, failed);
    }
    resend(table, [...steps.map(({ id }) => id), ...again]);
    move.run(at);
    held = at;
    return true;
  });
  return { held, save: (at: Progress, steps: Step[] = [], again: string[] = []) => save.immediate(at, steps, again) };
}

export function record(file: string, steps: string, history: boolean) {
  const deadline = performance.now() + budget;
  const table = connect(steps);
  try {
    table.transaction(open).immediate(table);
    const { held, save } = writer(table);
    const plan = planner(table, history);
    return opened(file, (source) => {
      const read = reader(source);
      let at = held.round < round ? { ...held, round, resent: "" } : held;
      let kept = at === held;
      let count = 0;
      let done = false;
      while (count < limit && performance.now() < deadline) {
        const turn = plan(at);
        if (!turn) {
          done = true;
          break;
        }
        at = turn.at;
        const { steps: listed = [], again = [] } = turn;
        const found = listed.filter(({ due }) => due).flatMap((step) => read(step, at.work === 1) ?? []);
        kept = found.length + again.length > 0;
        if (!kept) continue;
        if (!save(at, found, again)) return { saved: count, done: false };
        count += found.length + again.length;
        Bun.sleepSync(pause);
      }
      const settled = kept || save(at);
      return { saved: count, done: done && settled };
    });
  } finally {
    table.close();
  }
}

function stamp(steps: string, finished: number, refresh: Refresh) {
  const table = connect(steps);
  try {
    table.query("UPDATE call_refresh SET finished = ?1, ms = ?2").run(finished, refresh === "failed" ? null : refresh);
  } finally {
    table.close();
  }
}

const Reply = Schema.Union([
  Schema.Struct({ saved: Schema.Int, done: Schema.Boolean }),
  Schema.Struct({ error: Schema.String }),
]);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

let running = false;
let failure: string | undefined;

export async function saveCalls(store: string, signal: AbortSignal, refresh: Refresh, steps = stepsFile) {
  if (running || signal.aborted) return;
  running = true;
  try {
    const args = [String(refresh)];
    await readStats(store, signal, { name: "tool calls", url: import.meta.url, timeout: 60_000, steps, args, decode });
    failure = undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (signal.aborted || reason === failure) return;
    failure = reason;
    throw error;
  } finally {
    running = false;
  }
}

if (import.meta.main) {
  try {
    const finished = Date.now();
    const [, , file, steps, job = ""] = process.argv;
    if (!file || !steps || !/^(history|failed|\d{1,9})?$/u.test(job))
      throw new Error("usage: calls.ts <opencode.db> <steps.db> [history | failed | <refresh ms>]");
    const result = record(file, steps, job === "history");
    if (job && job !== "history") stamp(steps, finished, job === "failed" ? job : Number(job));
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stdout.write(JSON.stringify({ error: `tool calls not saved: ${reason}` }));
  }
}
