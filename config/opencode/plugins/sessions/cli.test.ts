import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("opencode-db --scan keeps the usual read limits for child sessions only", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sessions-cli-"));
  try {
    const file = path.resolve(root, "history.db");
    using db = new Database(file);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, time_created INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER);
      CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
      INSERT INTO session_v2 VALUES
        ('ses_root', NULL, NULL, 'Root', 1),
        ('ses_fork', NULL, 'ses_root', 'Fork', 2),
        ('ses_child', 'ses_root', NULL, 'Child', 3),
        ('ses_hidden', 'ses_root', NULL, '[REFUSALS] Private notes', 4);
      INSERT INTO session_message VALUES ('msg_a', 'ses_child', 1), ('msg_b', 'ses_hidden', 1);
    `);

    const cli = path.join(import.meta.dir, "cli.ts");
    const scan = "SELECT count(*) AS n FROM session_message";
    for (const [id, sql, allowed] of [
      ["ses_child", scan, false],
      ["ses_hidden", scan, false],
      ["ses_child", `${scan} WHERE session_id = 'ses_child'`, true],
      ["ses_root", scan, true],
      ["ses_fork", scan, true],
      ["ses_unknown", scan, true],
      ["", scan, true],
      [undefined, scan, true],
    ] as const) {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", cli, "--scan", sql], {
        env: { OPENCODE_DB: file, OPENCODE_SESSION_ID: id },
      });
      const error = result.stderr.toString();
      expect(result.exitCode, `${id}: ${sql}\n${error}`).toBe(allowed ? 0 : 1);
      if (allowed) {
        expect(result.stdout.toString()).toBe('{"n":1}\n');
      } else {
        expect(result.stdout.toString()).toBe("");
        expect(error).toContain("parent");
        expect(error).not.toContain("Private notes");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
