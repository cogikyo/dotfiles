#!/usr/bin/env -S nice -n 19 bun --config=/dev/null --no-env-file --tsconfig-override=/dev/null
import { Database } from "bun:sqlite";
import { closeSync, lstatSync, mkdirSync, openSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { duration, timed } from "../sessions/cli.ts";
import { located } from "../sessions/path.ts";
import { snapshot } from "../sessions/query.ts";

const schema = `
  CREATE TABLE source (stamp TEXT NOT NULL);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, seq INTEGER NOT NULL, updated INTEGER NOT NULL,
    layout TEXT NOT NULL, names TEXT, stamps TEXT NOT NULL
  );
  PRAGMA user_version = 1`;

type Session = {
  id: string;
  created: number;
  slug: string | null;
  updated: number;
  seq: number | null;
  mine: number;
};
type Saved = { incarnation: string; seq: number; updated: number; layout: string; names: string | null };
type Stamp = { message: string; part: number | null; updated: number; bytes: number };
type Call = { status: string | null; input: string | null };

const ends = "/ \"\\;`')*$,|".split("").map((c) => `coalesce(nullif(instr(rest, char(${c.charCodeAt(0)})), 0), 999)`);
const mentions = `
  WITH RECURSIVE occ(rest) AS (
    SELECT substr(?1, instr(?1, '/tmp/opencode/') + 14) WHERE ?1 LIKE '%/tmp/opencode/%'
    UNION ALL
    SELECT substr(rest, instr(rest, '/tmp/opencode/') + 14) FROM occ WHERE instr(rest, '/tmp/opencode/') > 0
  )
  SELECT substr(rest, 1, min(${ends.join()}) - 1) AS name, ?1 GLOB '*/tmp/opencode/[^< "/\\]*' AS mine
  FROM occ WHERE name <> '' AND name NOT LIKE '<%'`;

class ScratchError extends Error {}

function open(target: string) {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  closeSync(openSync(target, "a", 0o600));
  const directory = lstatSync(path.dirname(target));
  const file = lstatSync(target);
  if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700 || !file.isFile() || (file.mode & 0o777) !== 0o600)
    throw new ScratchError("scratch store must be private");
  return new Database(target, { strict: true });
}

function initialize(table: Database) {
  table.run("PRAGMA busy_timeout = 600000");
  table
    .transaction(() => {
      table.run("PRAGMA locking_mode = EXCLUSIVE");
      const { user_version } = table.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
      if (user_version === 0) table.run(schema);
      else if (user_version !== 1) throw new ScratchError(`unsupported scratch store version ${user_version}`);
    })
    .exclusive();
  table.run("PRAGMA synchronous = EXTRA; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY");
  const mode = table.query<{ journal_mode: string }, []>("PRAGMA journal_mode = TRUNCATE").get()!;
  if (mode.journal_mode !== "truncate") throw new ScratchError("cannot truncate the scratch store journal");
}

function identity(file: string) {
  const { ino, birthtimeNs } = statSync(file, { bigint: true });
  return `${ino}:${birthtimeNs}`;
}

function revision(db: Database, raw: string) {
  const exists = db.query(`SELECT 1 FROM ${raw}.sqlite_schema WHERE type = 'table' AND name = ?1`);
  return Bun.SHA256.hash(
    JSON.stringify([
      db.query(`PRAGMA ${raw}.schema_version`).get(),
      db.query(`PRAGMA ${raw}.user_version`).get(),
      exists.get("migration") && db.query(`SELECT id, time_completed FROM ${raw}.migration ORDER BY id`).all(),
      exists.get("kv") && db.query(`SELECT value FROM ${raw}.kv WHERE key = 'migration.v1-v2'`).get(),
    ]),
    "hex",
  );
}

function prune(table: Database, stamp: string, sessions: Session[]) {
  if (!table.query("SELECT 1 FROM source WHERE stamp = ?1").get(stamp)) {
    table.transaction(() => {
      table.run("DELETE FROM sessions; DELETE FROM source");
      table.query("INSERT INTO source VALUES (?1)").run(stamp);
    })();
    return;
  }
  const live = sessions.filter((s) => s.seq !== null && s.seq >= 0).map((s) => s.id);
  table.query("DELETE FROM sessions WHERE id NOT IN (SELECT value FROM json_each(?1))").run(JSON.stringify(live));
}

function reader(db: Database, table: Database, settled: number) {
  const inline = db.query<Call, [string, string]>(`
    SELECT json_extract(c.value, '$.state.status') AS status, CAST(json_extract(c.value, '$.state.input') AS TEXT) AS input
    FROM session_message m, json_each(m.data, '$.content') c
    WHERE m.session_id = ?1 AND m.id = ?2 AND m.type = 'assistant'
      AND json_type(m.data, '$.content') = 'array' AND json_extract(c.value, '$.type') = 'tool'`);
  const split = db.query<Call, [string, string, number]>(`
    SELECT json_extract(data, '$.state.status') AS status, CAST(json_extract(data, '$.state.input') AS TEXT) AS input
    FROM session_part WHERE session_id = ?1 AND message_id = ?2 AND ordinal = ?3 AND type = 'tool'`);
  const match = table.query<{ name: string; mine: number }, [string]>(mentions);
  const rows = db.query<Stamp, [string]>(`
    SELECT id AS message, NULL AS part, time_updated AS updated, octet_length(data) AS bytes
    FROM session_message WHERE session_id = ?1 AND type = 'assistant'
    UNION ALL
    SELECT message_id, ordinal, time_updated, octet_length(data)
    FROM session_part WHERE session_id = ?1 AND type = 'tool'`);
  const saved = table.query<{ stamps: string }, [string]>("SELECT stamps FROM sessions WHERE id = ?1");
  function extract(calls: Call[], own: number) {
    const folders = new Set<string>();
    let stable = true;
    for (const { status, input } of calls) {
      if (status !== "completed" && status !== "error") stable = false;
      if (input === null) continue;
      for (const hit of match.iterate(input)) {
        if (!hit.mine) stable = false;
        if (hit.mine || !own) folders.add(hit.name);
      }
    }
    return { names: [...folders], stable };
  }
  return ({ id, mine }: Session, compare: boolean) => {
    const previous = new Map<string, string[]>(compare ? JSON.parse(saved.get(id)!.stamps) : []);
    const stamps = new Map<string, string[]>();
    const names = new Set<string>();
    let complete = true;
    for (const { message, part, updated, bytes } of rows.iterate(id)) {
      const key = JSON.stringify([message, part, updated, bytes]);
      let stable = updated > 0 && updated < settled;
      let found = stable && previous.get(key);
      if (!found) {
        const result = extract(part === null ? inline.all(id, message) : split.all(id, message, part), mine);
        stable &&= result.stable;
        found = result.names;
      }
      if (stable) stamps.set(key, found);
      else complete = false;
      for (const name of found) names.add(name);
    }
    return { names: [...names], stamps, complete };
  };
}

function inventory(db: Database, table: Database, settled: number) {
  const read = reader(db, table, settled);
  const layout = db.query<{ ids: string }, [string]>(`
    SELECT json_group_array(json_array(id, time_created)) AS ids FROM session_message WHERE session_id = ?1
    UNION ALL
    SELECT json_group_array(json_array(message_id, ordinal)) FROM session_part WHERE session_id = ?1`);
  const saved = table.query<Saved, [string]>(
    "SELECT incarnation, seq, updated, layout, names FROM sessions WHERE id = ?1",
  );
  const save = table.query("INSERT OR REPLACE INTO sessions VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)");
  return (session: Session): string[] => {
    const { id, slug, created, updated, seq } = session;
    if (seq === null || seq < 0) return read(session, false).names;
    const incarnation = Bun.SHA256.hash(JSON.stringify([created, slug]), "hex");
    const shape = Bun.SHA256.hash(JSON.stringify(layout.all(id)), "hex");
    const old = saved.get(id);
    const same = old?.incarnation === incarnation && updated >= old.updated;
    const equal = same && seq === old.seq && updated === old.updated && old.layout === shape;
    if (equal && old.names !== null) return JSON.parse(old.names);
    const { names, stamps, complete } = read(session, equal || (same && seq > old.seq));
    save.run(
      id,
      incarnation,
      seq,
      updated,
      shape,
      complete ? JSON.stringify(names) : null,
      JSON.stringify([...stamps]),
    );
    return names;
  };
}

export function scratch(file: string, target: string, root: string, cutoff: number) {
  using table = open(target);
  initialize(table);
  const source = identity(file);
  const warmed = new Set<string>();
  let filling = true;
  let local = false;
  const slice = table.transaction((sessions: Session[], names: ReturnType<typeof inventory>) => {
    const mine = new Set<string>();
    const peers = new Set<string>();
    const until = performance.now() + 500;
    for (const session of sessions) {
      if (!session.mine && !local) break;
      if (filling && warmed.has(session.id)) continue;
      for (const name of names(session)) {
        if (session.mine) mine.add(name);
        else if (mine.has(name)) peers.add(name);
      }
      if (mine.size) local = true;
      if (!filling) continue;
      warmed.add(session.id);
      if (performance.now() >= until) return;
    }
    return Array.from(mine, (name) => ({ name, shared: Number(peers.has(name)) })).toSorted(
      (a, b) => a.shared - b.shared || Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    );
  });
  for (;;) {
    const partial = filling && warmed.size > 0;
    const settled = Date.now() - 60_000;
    const rows = snapshot(file, (db, raw, redact) => {
      if (identity(file) !== source) throw new ScratchError("history changed");
      const slug = db.query("SELECT * FROM session_v2").columnNames.includes("slug") ? "slug" : "NULL";
      const sessions = db
        .query<Session, [string, number]>(`
        SELECT s.id, time_created AS created, time_updated AS updated, ${slug} AS slug, seq,
          iif(s.id = ?1 OR parent_id = ?1, 1, 0) AS mine
        FROM session_v2 s LEFT JOIN event_sequence ON aggregate_id = s.id
        WHERE time_updated >= ?2 ORDER BY mine DESC`)
        .all(root, cutoff);
      prune(table, source + revision(db, raw), sessions);
      return slice(sessions, inventory(db, table, settled))?.map(({ name, shared }) => ({
        name: redact(name),
        mine: 1,
        shared,
      }));
    });
    if (!rows) continue;
    if (!partial) return rows;
    filling = false;
    local = false;
  }
}

const safe = new Set([
  "malformed JSON",
  "database is locked",
  "file is not a database",
  "database disk image is malformed",
]);

function check(root: string, cutoff: number) {
  const state = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  try {
    return scratch(located("latest"), path.join(state, "opencode", "scratch", "scratch.db"), root, cutoff);
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    if (cause instanceof ScratchError || (cause instanceof Error && safe.has(cause.message))) throw cause;
    if (cause instanceof SyntaxError) throw new Error("invalid scratch store", { cause: error });
    throw new Error("cannot read history or scratch store", { cause: error });
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const timeout = args[0] === "--timeout" ? args.splice(0, 2)[1] : "2m";
    const [root, since] = args;
    const now = new Date();
    const cutoff = since === undefined ? now.setDate(now.getDate() - 3) : Number(since);
    if (!root || root.startsWith("-") || !timeout || args.length > 2 || since === "" || !Number.isSafeInteger(cutoff))
      throw new Error("usage: scratch.ts [--timeout 2m] <root ID> [cutoff ms]");
    const rows = await timed(duration(timeout), `scratch: timed out after ${timeout}; keep the scratch`, () =>
      check(root, cutoff),
    );
    if (rows.length) writeFileSync(1, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  } catch (error) {
    console.error(`scratch: ${error instanceof Error ? error.message : "sharing check failed"}; keep the scratch`);
    process.exitCode = 1;
  }
}
