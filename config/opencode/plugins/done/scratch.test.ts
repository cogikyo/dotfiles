import { afterAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshot } from "../sessions/query.ts";
import { scratch } from "./scratch.ts";

const oracle = readFileSync(new URL("./cleanup.sql", import.meta.url), "utf8");
const tmp = mkdtempSync(path.join(tmpdir(), "scratch-sharing-"));
const now = 1_800_000_000_000;
const prefix = "/tmp/opencode/";
const tool = (input: unknown, status = "completed") => ({ type: "tool", state: { status, input } });
let db: Database;
let file: string;
let target: string;

beforeEach(() => {
  setSystemTime(now);
  const dir = mkdtempSync(path.join(tmp, "case-"));
  file = path.join(dir, "history.db");
  target = path.join(dir, "scratch.db");
  db = new Database(file);
  db.run(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT,
      time_created INTEGER, time_updated INTEGER, slug TEXT);
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER,
      time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT,
      time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
    INSERT INTO session_v2 VALUES
      ('root', NULL, NULL, NULL, 1, 10, 'first'),
      ('child', 'root', NULL, NULL, 1, 10, 'second'),
      ('peer', 'child', NULL, NULL, 1, 10, 'third'),
      ('old', 'root', NULL, NULL, 1, 9, 'fourth');
    INSERT INTO event_sequence SELECT id, 1 FROM session_v2;
    INSERT INTO session_message SELECT id, id, 'assistant', 1, 1, '{}' FROM session_v2`);
  return () => {
    setSystemTime();
    db.close();
  };
});

afterAll(() => rmSync(tmp, { recursive: true }));

function inline(id: string, ...content: unknown[]) {
  db.query("UPDATE session_message SET data = ?2 WHERE id = ?1").run(id, JSON.stringify({ content }));
}

function part(id: string, item: unknown, updated = 1, ordinal = 0) {
  db.query("INSERT OR REPLACE INTO session_part VALUES (?1, ?1, ?2, 'tool', ?3, ?4)").run(
    id,
    ordinal,
    updated,
    JSON.stringify(item),
  );
}

function compare(root = "root") {
  const expected = snapshot(file, (source) =>
    source.query<ReturnType<typeof scratch>[number], [string, number]>(oracle).all(root, 10),
  );
  expect(scratch(file, target, root, 10)).toEqual(expected);
}

test("inline and split calls agree with the SQL, including its case, escape, length and tree rules", () => {
  const paths = "/ \"\\;`')*$,|".split("").map((end, i) => `${prefix}name${i}${end}tail`);
  inline("root", tool({ paths }), tool(`${prefix}${"ü".repeat(1_000)}`), tool(`${prefix}<example>`));
  part("child", tool(`${prefix}${"a".repeat(50_001)}/ "\\;\`')*$,|`));
  part("root", tool(`${prefix}both ${prefix}🍇 ${prefix}\uE000 ${prefix}d`));
  inline("child", tool({ command: `${prefix}child ${prefix}old` }, "error"));
  part("peer", tool("1234567890123d /TMP/OPENCODE/unused"));
  inline("peer", tool(`${prefix}both`), tool(`${prefix}child`));
  part("old", tool(`${prefix}old ${prefix}expired`));
  compare();
  compare("peer");
  db.run("UPDATE session_v2 SET parent_id = NULL WHERE id = 'old'");
  compare();
});

test("a peer can add a call, move inline calls to parts, and revert history", () => {
  inline("root", tool(`${prefix}one ${prefix}two`));
  inline("peer", tool(`${prefix}one`));
  compare();
  part("peer", tool(`${prefix}two`));
  db.run("UPDATE event_sequence SET seq = 2 WHERE aggregate_id = 'peer'");
  compare();
  inline("peer");
  part("peer", tool(`${prefix}one`), 2, 1);
  db.run("UPDATE event_sequence SET seq = 3 WHERE aggregate_id = 'peer'");
  compare();
  db.run("DELETE FROM session_part; UPDATE event_sequence SET seq = 1 WHERE aggregate_id = 'peer'");
  compare();
});

test("a settled call with a new update time can change folders without changing size", () => {
  inline("root", tool(`${prefix}new`));
  part("peer", tool(`${prefix}old`));
  compare();
  part("peer", tool(`${prefix}new`), 2);
  db.run("UPDATE event_sequence SET seq = 2 WHERE aggregate_id = 'peer'");
  compare();
});

test("a running tool or recent write can gain an input without changing its stamp", () => {
  inline("root", tool(`${prefix}new ${prefix}run`));
  part("peer", tool(`${prefix}old`), now);
  inline("peer", tool(".".repeat(prefix.length + 3), "running"));
  compare();
  part("peer", tool(`${prefix}new`), now);
  inline("peer", tool(`${prefix}run`, "running"));
  db.run("UPDATE event_sequence SET seq = 2 WHERE aggregate_id = 'peer'");
  setSystemTime(now + 120_000);
  compare();
});

test("reimport and missing counters invalidate earlier answers even with the same message IDs", () => {
  inline("root", tool(`${prefix}new`));
  inline("peer", tool(`${prefix}old`));
  compare();
  db.run("UPDATE session_v2 SET slug = 'reimported' WHERE id = 'peer'");
  inline("peer", tool(`${prefix}new`));
  compare();
  db.run("DELETE FROM event_sequence WHERE aggregate_id = 'peer'");
  inline("peer", tool(`${prefix}old`));
  compare();
  inline("peer", tool(`${prefix}new`));
  compare();
});

test("a database replacement or migration invalidates matching session and row stamps", () => {
  db.run("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER)");
  db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
  inline("root", tool(`${prefix}new`));
  inline("peer", tool(`${prefix}old`));
  compare();
  db.close();
  copyFileSync(file, file + ".copy");
  file += ".copy";
  db = new Database(file);
  inline("peer", tool(`${prefix}new`));
  compare();
  db.run("INSERT INTO migration VALUES ('fixture', 1)");
  inline("peer", tool(`${prefix}old`));
  compare();
  db.run(`INSERT INTO kv VALUES ('migration.v1-v2', '{"phase":"sessions","cursor":"peer"}')`);
  inline("peer", tool(`${prefix}new`));
  compare();
});

test("hidden sessions and forks never contribute, and a later refusal removes cached names", () => {
  inline("root", tool(`${prefix}both ${prefix}hidden`));
  inline("old", tool(`${prefix}hidden`));
  part("peer", tool(`${prefix}both ${prefix}private`));
  db.run(
    "UPDATE session_v2 SET title = '[REFUSALS] Hidden session', time_updated = 10, parent_id = NULL WHERE id = 'old'",
  );
  compare();
  db.run("UPDATE session_v2 SET fork_session_id = 'old' WHERE id = 'peer'");
  compare();
  using store = new Database(target, { readonly: true });
  expect(store.query("SELECT 1 FROM sessions WHERE id IN ('peer', 'old')").get()).toBeNull();
  expect(readFileSync(target).includes("private")).toBeFalse();
  db.run("UPDATE session_part SET data = 'invalid'");
  expect(scratch(file, target, "root", 10)).toEqual([
    { name: "both", mine: 1, shared: 0 },
    { name: "hidden", mine: 1, shared: 0 },
  ]);
});

test("an interrupted fill keeps completed slices, and no local names skips peer history", () => {
  db.run("UPDATE session_message SET data = 'invalid' WHERE id = 'peer'");
  expect(scratch(file, target, "root", 10)).toEqual([]);
  inline("root", tool(`${prefix}here`));
  db.run("UPDATE event_sequence SET seq = 2 WHERE aggregate_id = 'root'");
  {
    using tick = spyOn(performance, "now");
    tick.mockReturnValueOnce(0).mockReturnValue(500);
    expect(() => scratch(file, target, "root", 10)).toThrow();
    using store = new Database(target, { readonly: true });
    expect(store.query("SELECT seq FROM sessions WHERE id = 'root'").get()).toEqual({ seq: 2 });
  }
  inline("peer", tool(`${prefix}here`));
  compare();
});

test("the final snapshot catches a peer changed between fill slices", () => {
  db.run("DELETE FROM session_v2 WHERE id = 'child'");
  inline("root", tool(`${prefix}here`));
  part("peer", tool(`${prefix}away`));
  using tick = spyOn(performance, "now");
  tick.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(500);
  using clock = spyOn(Date, "now");
  clock.mockReturnValueOnce(now).mockImplementationOnce(() => {
    part("peer", tool(`${prefix}here`), 2);
    db.run("UPDATE event_sequence SET seq = 2 WHERE aggregate_id = 'peer'");
    return now;
  });
  expect(scratch(file, target, "root", 10)).toEqual([{ name: "here", mine: 1, shared: 1 }]);
});
