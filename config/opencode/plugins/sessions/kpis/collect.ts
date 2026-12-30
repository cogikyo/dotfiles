import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import path from "node:path";
import { workplace } from "../../guard/policy.ts";
import { opened } from "../../mail/store.ts";
import { Question } from "../../question/ledger.ts";
import { assigned } from "../idle.ts";
import { below, conceal, type Link } from "../query.ts";
import { namespace } from "../snooze/key.ts";
import { connect } from "../steps.ts";
import { tag } from "../tags.ts";
import { outcomes, recorder } from "./events.ts";
import { sample, survey, type Probe, type Task } from "./spans.ts";
import { beginning, day, windows } from "./windows.ts";

type Root = Task & { seq: number };
type Entry = Link & { directory: string; worktree: string | null; automation: number };
type Listed = Link & {
  created: number;
  updated: number;
  archived: number | null;
  metadata: string | null;
  valid: number;
  seq: number;
};
type State = { since: number; ready: number };

const schema = `
  CREATE TABLE meta (since INTEGER NOT NULL, ready INTEGER NOT NULL);
  CREATE TABLE roots (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, task INTEGER NOT NULL, closed INTEGER,
    seq INTEGER, cursor INTEGER NOT NULL DEFAULT -1, sample INTEGER, status TEXT
  ) WITHOUT ROWID;
  CREATE TABLE facts (
    session TEXT NOT NULL REFERENCES roots ON DELETE CASCADE, id TEXT NOT NULL, seq INTEGER NOT NULL,
    at INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE (session,id)
  );
  CREATE TABLE spans (
    session TEXT NOT NULL REFERENCES roots ON DELETE CASCADE, start INTEGER NOT NULL,
    end INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (session,start)
  ) WITHOUT ROWID;
  PRAGMA user_version=1`;

function open(table: Database, now: number) {
  table.run("PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE");
  return table
    .transaction(() => {
      const { user_version } = table.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
      if (user_version > 1) throw new Error("Unsupported KPI version");
      if (!user_version) {
        table.run(schema);
        table.query("INSERT INTO meta VALUES (?,0)").run(now);
      }
      return table.query<State, []>("SELECT * FROM meta").get()!;
    })
    .immediate();
}

function scope(db: Database) {
  const links = db
    .query<Entry, []>(`
    SELECT s.id, parent_id AS parent, fork_session_id AS fork, title, directory, p.worktree,
      iif(json_valid(metadata),json_type(metadata,'$.automation') IS NOT NULL,0) AS automation
    FROM session_v2 s LEFT JOIN project p ON p.id=s.project_id`)
    .all();
  const excluded = conceal(links);
  const cache = new Map<string, boolean>();
  const work = (dir: string) =>
    cache.getOrInsertComputed(dir, (cwd) => {
      try {
        return !path.isAbsolute(cwd) || !!workplace({ args: [], cwd });
      } catch {
        return true;
      }
    });
  for (const { id, fork, directory, worktree, automation } of links) {
    if (excluded.has(id)) continue;
    if (fork || automation || id.startsWith("ses_aut_") || work(directory) || (worktree && work(worktree)))
      excluded.add(id);
  }
  const hidden = below(links, excluded);
  db.run("CREATE TEMP TABLE excluded(id TEXT PRIMARY KEY) WITHOUT ROWID");
  db.query("INSERT INTO excluded SELECT value FROM json_each(?)").run(JSON.stringify([...hidden]));
  db.run("CREATE TEMP VIEW session_v2 AS SELECT * FROM main.session_v2 WHERE id NOT IN excluded");
}

function roster(db: Database, from: number): Root[] {
  const rows = db
    .query<Listed, [number]>(`
    SELECT id,title,metadata,time_created AS created,time_updated AS updated,time_archived AS archived,
      iif(json_valid(metadata),json_type(metadata)='object',metadata IS NULL) AS valid, coalesce(seq,time_updated) AS seq
    FROM session_v2 LEFT JOIN event_sequence ON aggregate_id=id
    WHERE parent_id IS NULL AND fork_session_id IS NULL AND (time_updated>=? OR time_archived IS NULL)`)
    .all(from);
  const roots: Root[] = [];
  for (const row of rows) {
    const { id, created, seq, updated, archived, valid } = row;
    const metadata = valid && row.metadata ? JSON.parse(row.metadata) : null;
    const closed = archived ?? (tag(row.title ?? undefined)?.state || metadata?.closed ? updated : null);
    if (closed && closed < from) continue;
    const role = assigned(row, metadata);
    const task = valid ? Number(role === "task" || role === "none") : -1;
    roots.push({ id, created, seq, task, closed });
  }
  return roots;
}

function register(table: Database, roots: Root[], cutoff: number, now: number) {
  table
    .query("DELETE FROM roots WHERE id NOT IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(roots.map((r) => r.id)));
  table.query("DELETE FROM facts WHERE at<?").run(cutoff);
  table.query("DELETE FROM spans WHERE end<?").run(cutoff);
  const save = table.query(`INSERT INTO roots (id,created,task,closed) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET task=excluded.task,
      sample=iif(roots.task=excluded.task,roots.sample,iif(excluded.task,?5,NULL)),
      status=iif(roots.task=excluded.task,roots.status,NULL),
      closed=iif(excluded.closed IS NULL,NULL,coalesce(roots.closed,excluded.closed))`);
  for (const { id, created, task, closed } of roots) save.run(id, created, task, closed, now);
}

function questions(db: Database, roots: Root[]) {
  const rows = db
    .query<{ value: string }, [string, string]>(
      `SELECT value FROM kv WHERE key GLOB ?1
     AND value->>'$.root' IN (SELECT value FROM json_each(?2))
     AND value->>'$.asker' IN (SELECT id FROM session_v2)`,
    )
    .all(`${namespace("question")}q/qst_*`, JSON.stringify(roots.map((r) => r.id)));
  return rows.map(({ value }) => JSON.parse(value)).filter(Schema.is(Question));
}

type Run = { table: Database; now: number; fill: boolean; ready: boolean };

function refresh(roots: Root[], save: ReturnType<typeof recorder>, { table, fill }: Run) {
  const deadline = performance.now() + 30_000;
  const state = table.query<{ seq: number | null; cursor: number }, [string]>(
    "SELECT seq,cursor FROM roots WHERE id=?",
  );
  let batch = 0;
  for (const root of roots) {
    const { seq, cursor } = state.get(root.id)!;
    if (seq === root.seq || (fill && seq !== null)) continue;
    let after: number | undefined = seq !== null && root.seq < seq ? -1 : cursor;
    while (after !== undefined) {
      after = save.record(root.id, root.seq, after, fill);
      if (!fill) continue;
      if (performance.now() > deadline) return false;
      if (after !== undefined || ++batch % 10 === 0) table.run("COMMIT; BEGIN IMMEDIATE");
    }
  }
  return true;
}

function load(source: Database, run: Run) {
  const { table, now, fill, ready } = run;
  source.run("PRAGMA temp_store=MEMORY; BEGIN");
  scope(source);
  const cutoff = now - 61 * day;
  const roots = roster(source, Math.max(beginning, cutoff));
  register(table, roots, cutoff, now);
  const save = recorder(source, table, Math.max(cutoff, beginning - 12 * day));
  if ((fill || ready) && refresh(roots, save, run)) {
    outcomes(source, table);
    if (fill) table.run("UPDATE meta SET ready=1");
  }
  if (fill) return;
  const cards = questions(source, roots);
  for (const q of cards) save.card(q);
  return survey(source, roots, cards, now);
}

const live: Probe = (groups) =>
  new Promise((resolve) => {
    process.once("message", resolve);
    process.send!(groups);
  });

export async function collect(store: string, file: string, fill: boolean, probe: Probe = live) {
  const table = connect(file);
  try {
    const now = Date.now();
    const { since, ready } = open(table, now);
    table.run("BEGIN IMMEDIATE");
    const check = opened(store, (source) => load(source, { table, now, fill, ready: !!ready }));
    if (check) sample(table, await check(probe), now, since);
    table.run("COMMIT");
    if (fill) return {};
    const reply = windows(table, now, since, !!ready);
    if (Buffer.byteLength(JSON.stringify(reply)) > 16 * 1024) throw new Error("KPI reply too large");
    return { reply, fill: !ready };
  } finally {
    table.close();
  }
}

if (import.meta.main) {
  try {
    const [, , store, file, mode] = process.argv;
    if (!store || !file) throw new Error("Missing KPI path");
    process.stdout.write(JSON.stringify(await collect(store, file, mode === "fill")));
  } catch {
    process.stdout.write(JSON.stringify({ error: "KPI collection failed" }));
  } finally {
    if (process.connected) process.disconnect!();
  }
}
