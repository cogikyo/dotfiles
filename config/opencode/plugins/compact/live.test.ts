import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { automations } from "./live.ts";

function withTempDb(setup: (db: Database) => void, check: (file: string) => void) {
  const dir = mkdtempSync("/tmp/opencode/compact-live-");
  const file = path.join(dir, "opencode.db");
  try {
    const db = new Database(file);
    try {
      setup(db);
    } finally {
      db.close();
    }
    check(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("live.automations", () => {
  test("returns empty array when automation table does not exist", () => {
    withTempDb(
      (db) => {
        db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
      },
      (file) => {
        expect(automations("ses_root", file)).toEqual([]);
      },
    );
  });

  test("queries active and paused automations by creator or target session without leaking action bodies", () => {
    const due = Date.UTC(2026, 11, 10, 18, 30, 0);
    const expires = Date.UTC(2026, 11, 11, 0, 0, 0);
    withTempDb(
      (db) => {
        db.run(`
          CREATE TABLE automation (
            id TEXT PRIMARY KEY,
            session_id TEXT,
            name TEXT NOT NULL,
            trigger TEXT NOT NULL,
            tz TEXT NOT NULL,
            action TEXT NOT NULL,
            status TEXT NOT NULL,
            next_due_at INTEGER,
            expires_at INTEGER
          )
        `);
        const insert = db.query(`
          INSERT INTO automation (id, session_id, name, trigger, tz, action, status, next_due_at, expires_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        `);
        insert.run(
          "aut_owned",
          "ses_root",
          "Build poll",
          JSON.stringify({ type: "every", every: "15 minutes" }),
          "America/Los_Angeles",
          JSON.stringify({
            type: "code",
            code: "const SECRET_TOKEN = 'super-secret'; return { done: false };",
            args: { key: "secret-arg" },
          }),
          "active",
          due,
          expires,
        );
        insert.run(
          "aut_targeted",
          "ses_other",
          "Reminder\nfrom peer",
          JSON.stringify({ type: "cron", cron: "0 9 * * 1-5" }),
          "UTC",
          JSON.stringify({ type: "prompt", prompt: "VERY_SECRET_PROMPT_BODY", to: { session: "ses_root" } }),
          "paused",
          due + 60_000,
          null,
        );
        insert.run(
          "aut_subagent",
          "ses_root",
          "PR watch",
          JSON.stringify({ type: "event", server: "github", event: "pr_merged", args: { token: "secret-event-arg" } }),
          "UTC",
          JSON.stringify({
            type: "prompt",
            prompt: "SECRET_SUBAGENT_PROMPT",
            to: { subagent: "scout/code", model: "agy/gemini-4-neon" },
          }),
          "active",
          null,
          null,
        );
        insert.run(
          "aut_shell",
          "ses_root",
          "Disk check",
          JSON.stringify({ type: "at", at: "2026-12-10T20:00", tz: "America/Los_Angeles" }),
          "UTC",
          JSON.stringify({ type: "shell", command: "curl -H 'Authorization: Bearer SECRET_SHELL'" }),
          "paused",
          due + 120_000,
          null,
        );
        insert.run(
          "aut_done",
          "ses_root",
          "Finished job",
          JSON.stringify({ type: "every", every: "5 minutes" }),
          "UTC",
          JSON.stringify({ type: "shell", command: "echo hi" }),
          "done",
          null,
          null,
        );
        insert.run(
          "aut_unrelated",
          "ses_other",
          "Other session job",
          JSON.stringify({ type: "every", every: "5 minutes" }),
          "UTC",
          JSON.stringify({ type: "prompt", prompt: "hi", to: { session: "ses_other" } }),
          "active",
          due,
          null,
        );
      },
      (file) => {
        const list = automations("ses_root", file);
        expect(list).toEqual([
          {
            id: "aut_owned",
            name: "Build poll",
            status: "active",
            trigger: "every 15 minutes",
            nextDueAt: due,
            expiresAt: expires,
            action: "code",
          },
          {
            id: "aut_subagent",
            name: "PR watch",
            status: "active",
            trigger: "event github/pr_merged",
            action: "prompt -> subagent `scout/code` (agy/gemini-4-neon)",
          },
          {
            id: "aut_targeted",
            name: "Reminder from peer",
            status: "paused",
            trigger: "cron `0 9 * * 1-5` (UTC)",
            nextDueAt: due + 60_000,
            action: "prompt -> `ses_root`",
          },
          {
            id: "aut_shell",
            name: "Disk check",
            status: "paused",
            trigger: "at 2026-12-10T20:00 (America/Los_Angeles)",
            nextDueAt: due + 120_000,
            action: "shell",
          },
        ]);
        const serialized = JSON.stringify(list);
        for (const leaked of [
          "SECRET_TOKEN",
          "secret-arg",
          "VERY_SECRET_PROMPT_BODY",
          "SECRET_SUBAGENT_PROMPT",
          "secret-event-arg",
          "SECRET_SHELL",
          "aut_done",
          "aut_unrelated",
        ]) {
          expect(serialized).not.toContain(leaked);
        }
      },
    );
  });
});
