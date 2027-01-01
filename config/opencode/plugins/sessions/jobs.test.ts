import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { jobs } from "./jobs.ts";

test("only live work in a visible tree counts, until the root has been idle for a day", () => {
  const dir = mkdtempSync("/tmp/opencode/session-jobs-");
  const file = `${dir}/db`;
  const db = new Database(file);
  try {
    db.run(`
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, metadata TEXT,
        time_idle INTEGER, time_busy INTEGER, time_archived INTEGER);
      CREATE TABLE job(session_id TEXT, kind TEXT, status TEXT, recovery TEXT);
      INSERT INTO session_v2(id, parent_id, title) VALUES ('root', NULL, 'Root'), ('child', 'root', 'Child'),
        ('worker', 'child', 'Worker'), ('hidden', NULL, '[REFUSALS] Hidden');
      INSERT INTO job VALUES ('root', 'subagent', 'running', '{}'), ('child', 'shell', 'running', '{"persistent":true}'),
        ('worker', 'shell', 'completed', '{}'), ('hidden', 'shell', 'running', '{}');
    `);
    const now = Date.now();
    const day = 86_400_000;
    db.run("UPDATE session_v2 SET time_idle = ?", [now]);
    const read = () => jobs(file, ["root", "child", "hidden", "root"], now);
    expect(read()).toEqual([]);
    db.run("UPDATE job SET status='running' WHERE session_id='worker'");
    expect(read()).toEqual(["root"]);
    db.run("UPDATE session_v2 SET time_archived=? WHERE id='child'", [now]);
    expect(read()).toEqual([]);
    db.run(`UPDATE session_v2 SET time_archived=NULL, metadata='{"closed":true}' WHERE id='child'`);
    expect(read()).toEqual([]);
    db.run(
      `UPDATE session_v2 SET metadata='{"codemodeAgent":{"childID":"child","structured":false,"closed":true}}' WHERE id='child'`,
    );
    expect(read()).toEqual([]);
    db.run("UPDATE session_v2 SET metadata=NULL WHERE id='child'");
    db.run("UPDATE session_v2 SET title='[REFUSALS] Child' WHERE id='child'");
    expect(read()).toEqual([]);
    db.run("INSERT INTO job VALUES ('root', 'shell', 'running', '{\"persistent\":false}')");
    expect(read()).toEqual(["root"]);
    db.run("UPDATE session_v2 SET time_idle=? WHERE id='root'", [now - day]);
    expect(read()).toEqual([]);
    db.run("UPDATE session_v2 SET time_busy=?, time_idle=? WHERE id='root'", [now, now - day - 1]);
    db.run("INSERT INTO session_v2(id, time_busy) VALUES ('first', ?)", [now]);
    db.run("INSERT INTO job VALUES ('first', 'shell', 'running', '{}')");
    const active = () => jobs(file, ["root", "first"], now).toSorted();
    expect(active()).toEqual(["first", "root"]);
    db.run("UPDATE session_v2 SET metadata='bad' WHERE id IN ('root', 'child')");
    expect(active()).toEqual(["first"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
