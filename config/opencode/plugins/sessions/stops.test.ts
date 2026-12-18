import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { stops } from "./stops.ts";

let dir: string;
let db: Database;
const second = 1_000;
const minute = 60 * second;
const filtered = { type: "provider.content-filter", message: "Provider blocked the response" };

function add(seq: number, type: string, at: number, data: Record<string, unknown> = {}) {
  db.run("INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, 'root', ?, ?, ?, ?)", [
    `msg_${seq}`,
    type,
    seq,
    at,
    JSON.stringify(data),
  ]);
}

beforeEach(() => {
  dir = mkdtempSync("/tmp/opencode/safety-stop-");
  db = new Database(`${dir}/db`);
  db.run(`
    CREATE TABLE session_v2(id TEXT, parent_id TEXT, fork_session_id TEXT, title TEXT, agent TEXT, metadata TEXT,
      revert TEXT, time_created INTEGER, time_archived INTEGER);
    CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    INSERT INTO session_v2 VALUES ('root', NULL, NULL, 'Root', 'collab', NULL, NULL, 0, NULL),
      ('lane', 'root', NULL, 'Lane', 'build', NULL, NULL, 0, NULL);
  `);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a filtered stop holds through a lane return, its repeat, silence and a model switch until user input", () => {
  const read = () => stops(`${dir}/db`, ["root"]);
  const failed = Date.UTC(2026, 11, 16, 9);
  const first = failed + 7 * second;
  const returned = first + 16 * minute + 52 * second;
  const repeat = returned + 11 * second;
  const switched = repeat + (5 * 60 + 35) * minute + 24 * second;

  add(1310, "user", failed - minute);
  add(1319, "assistant", failed, { error: filtered, finish: "error" });
  add(1328, "idle", first, { outcome: "failed", error: filtered });
  expect(read()).toEqual([{ root: "root", since: first, returned: 0 }]);

  add(1331, "synthetic", returned, { metadata: { source: "subagent", childID: "lane", state: "completed" } });
  add(1332, "assistant", returned, { error: filtered, finish: "error" });
  add(1334, "idle", repeat, { outcome: "failed", error: filtered });
  add(1336, "model-switched", switched, { model: { id: "neon" } });
  expect(read()).toEqual([{ root: "root", since: first, returned: 1 }]);

  add(1339, "user", switched);
  expect(read()).toEqual([]);
});
