import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { ProviderStats } from "./rpc.ts";
import { providerStats, readProviderStats, usage } from "./stats.ts";

const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * day;
const now = Date.parse("2026-12-10T12:00:00.000Z");

const root = mkdtempSync(path.join(tmpdir(), "sessions-stats-"));
let file = "";
let cases = 0;

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  cases += 1;
  file = path.join(root, `case-${cases}.db`);
  const db = new Database(file);
  db.run(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, metadata TEXT, time_archived INTEGER,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`);
  db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.run(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`);
  db.run("CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq)");
  db.run("CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq)");
  db.run("CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id)");
  db.run("CREATE INDEX session_message_time_created_idx ON session_message (time_created)");
  db.run("CREATE INDEX session_v2_parent_time_updated_idx ON session_v2 (parent_id, time_updated)");
  db.close();
});

type Session = { parent?: string; fork?: string; title?: string; created?: number };
type Tokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };

type Seed = {
  session: (id: string, options?: Session) => void;
  message: (sessionID: string, time: number, data: object | string, type?: string) => void;
};

function seed(write: (db: Seed) => void) {
  const db = new Database(file);
  let seq = 0;
  function session(id: string, { parent, fork, title, created = now - week * 2 }: Session = {}) {
    db.query(
      "INSERT INTO session_v2 (id, parent_id, fork_session_id, title, time_created, time_updated) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
    ).run(id, parent ?? null, fork ?? null, title ?? null, created);
  }
  function message(sessionID: string, time: number, data: object | string, type = "assistant") {
    seq += 1;
    db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)",
    ).run(`msg_${seq}`, sessionID, type, seq, time, typeof data === "string" ? data : JSON.stringify(data));
  }
  try {
    write({ session, message });
  } finally {
    db.close();
  }
}

const step = (providerID: unknown, tokens: Tokens = { input: 1 }, cost = 0) => ({
  model: { id: "model", providerID },
  tokens,
  cost,
});

const stats = () => providerStats(file, now);

const window = (label: string) => {
  const found = stats().windows.find((entry) => entry.label === label);
  if (!found) throw new Error(`missing ${label}`);
  return found;
};

const byID = (label: string) => new Map(window(label).providers.map((entry) => [entry.provider_id, entry]));

test("empty store reports both windows with no providers", () => {
  const result = stats();
  const empty = {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    estimate_usd: 0,
    unpriced_tokens: 0,
  };
  const totals = { ...empty, sessions: 0, subagents: 0, steps: 0, cost_usd: 0 };
  expect(result).toEqual({
    observed_at: "2026-12-10T12:00:00.000Z",
    roots: { open: 0, closed: 0 },
    hourly: Array.from({ length: 24 }, () => empty),
    windows: [
      { label: "24h", hours: 24, totals, providers: [] },
      { label: "7d", hours: 168, totals, providers: [] },
    ],
  });
  expect(new Date(result.observed_at).getTime()).toBe(now);
});

test("window boundaries include their start and now, and count a session once per window", () => {
  seed(({ session, message }) => {
    session("ses_a");
    const times = [now, now - day, now - day - 1, now - week, now - week - 1, now + 1];
    for (const [index, time] of times.entries()) message("ses_a", time, step("openai", { input: 2 ** index }, 1));
  });
  expect(byID("24h").get("openai")).toMatchObject({
    sessions: 1,
    subagents: 0,
    steps: 2,
    input_tokens: 3,
    cost_usd: 2,
  });
  expect(byID("7d").get("openai")).toMatchObject({
    sessions: 1,
    subagents: 0,
    steps: 4,
    input_tokens: 15,
    cost_usd: 4,
  });
});

test("splits sessions from subagents per raw provider and counts multi-provider sessions in each", () => {
  seed(({ session, message }) => {
    session("ses_r1");
    session("ses_r2");
    session("ses_c1", { parent: "ses_r1" });
    session("ses_c2", { parent: "ses_r2" });
    session("ses_g1", { parent: "ses_c1" });
    message("ses_r1", now - hour, step("anthropic"));
    message("ses_r1", now - hour, step("gemini"));
    message("ses_r2", now - hour, step("anthropic-personal"));
    message("ses_c1", now - hour, step("anthropic"));
    message("ses_c1", now - 2 * hour, step("anthropic"));
    message("ses_c2", now - hour, step("anthropic-cullyn"));
    message("ses_g1", now - hour, step("anthropic"));
  });
  const providers = byID("24h");
  expect([...providers.keys()]).toEqual(["anthropic", "anthropic-cullyn", "anthropic-personal", "gemini"]);
  expect(providers.get("anthropic")).toMatchObject({ sessions: 1, subagents: 2, steps: 4 });
  expect(providers.get("anthropic-personal")).toMatchObject({ sessions: 1, subagents: 0, steps: 1 });
  expect(providers.get("anthropic-cullyn")).toMatchObject({ sessions: 0, subagents: 1, steps: 1 });
  expect(providers.get("gemini")).toMatchObject({ sessions: 1, subagents: 0, steps: 1 });
});

test("hides REFUSALS trees, forks, and recent descendants of old REFUSALS ancestors", () => {
  seed(({ session, message }) => {
    session("ses_ok");
    session("ses_x", { title: "[REFUSALS] secret" });
    session("ses_y", { title: "[CLOSED,REFUSALS] closed secret" });
    session("ses_xc", { parent: "ses_x" });
    session("ses_xg", { parent: "ses_xc" });
    session("ses_xcf", { fork: "ses_xc", created: now - 3 * hour });
    session("ses_yf", { fork: "ses_y", created: now - 3 * hour });
    session("ses_yfc", { parent: "ses_yf", created: now - 3 * hour });
    session("ses_old", { title: "[REFUSALS] ancient", created: now - 30 * day });
    session("ses_oldc", { parent: "ses_old", created: now - hour });
    session("ses_oldf", { fork: "ses_old", created: now - hour });
    message("ses_ok", now - hour, step("openai"));
    for (const id of ["ses_x", "ses_y", "ses_xc", "ses_xg", "ses_xcf", "ses_yf", "ses_yfc", "ses_oldc", "ses_oldf"])
      message(id, now - 10 * 60_000, step("anthropic"));
  });
  for (const label of ["24h", "7d"]) expect([...byID(label).keys()]).toEqual(["openai"]);
});

test("drops messages a fork copied from before it was created", () => {
  seed(({ session, message }) => {
    session("ses_src");
    session("ses_fork", { fork: "ses_src", created: now - hour });
    message("ses_src", now - 2 * hour, step("openai"));
    message("ses_fork", now - 2 * hour, step("openai"));
    message("ses_fork", now - 2 * hour, step("xai", { input: 100 }));
    message("ses_fork", now - hour, step("xai", { input: 7 }));
    message("ses_fork", now - 30 * 60_000, step("xai", { input: 5 }));
  });
  const providers = byID("24h");
  expect(providers.get("openai")).toMatchObject({ sessions: 1, subagents: 0, steps: 1 });
  expect(providers.get("xai")).toMatchObject({ sessions: 1, steps: 2, input_tokens: 12 });
});

test("counts only assistant rows, including ones with no tokens or cost", () => {
  seed(({ session, message }) => {
    session("ses_a");
    const heavy = step("openai", { input: 1000, output: 1000 }, 5);
    for (const type of ["compaction", "model-switched", "user", "synthetic", "idle"])
      message("ses_a", now - hour, heavy, type);
    message("ses_a", now - hour, { model: { id: "model", providerID: "openai" } });
    message("ses_a", now - hour, { model: { id: "model", providerID: "openai" }, tokens: null, cost: null });
  });
  expect(window("24h").providers).toEqual([
    {
      provider_id: "openai",
      sessions: 1,
      subagents: 0,
      steps: 2,
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0,
      estimate_usd: 0,
      unpriced_tokens: 0,
    },
  ]);
});

test("prices agy native usage once without counting context snapshots or changing other providers", () => {
  const model = { id: "gemini-4-neon", providerID: "agy" };
  const native = { usage: { input: 50, output: 20, reasoning: 10, cache: { read: 180, write: 7 } } };
  seed(({ session, message }) => {
    session("ses_old");
    session("ses_turn");
    message("ses_old", now - 2 * hour, { model, tokens: { input: 5000 } });
    message("ses_old", now - 2 * hour, {
      model,
      tokens: { input: 6000 },
      native: { usage: { input: "100", output: -1, reasoning: true, cache: { read: "400", write: null } } },
    });
    message("ses_turn", now - hour, { model, tokens: { input: 90 }, finish: "tool-calls" });
    message("ses_turn", now, { model, tokens: { cache: { read: 120 }, output: 20, reasoning: 10 }, native });
    message("ses_old", now - 3 * day, { model: { ...model, providerID: "gemini" }, tokens: { input: 7000 } });
    message("ses_turn", now - 2 * day, {
      model: { ...model, providerID: "google-ai-plan" },
      tokens: { input: 2 },
      native,
    });
  });
  const reported = {
    input_tokens: 50,
    output_tokens: 20,
    reasoning_tokens: 10,
    cache_read_tokens: 180,
    cache_write_tokens: 7,
    estimate_usd: 0.000627,
    unpriced_tokens: 7,
  };
  const agy = { ...reported, sessions: 2, subagents: 0, steps: 4, cost_usd: 0 };
  const result = stats();
  expect(result.hourly.at(-1)).toEqual(reported);
  for (const slot of result.hourly.slice(-3, -1))
    expect(slot).toMatchObject({ input_tokens: 0, estimate_usd: 0, unpriced_tokens: 0 });
  expect(result.windows[0].totals).toEqual(agy);
  expect(result.windows[1].providers).toEqual([
    { provider_id: "agy", ...agy },
    expect.objectContaining({ provider_id: "gemini", sessions: 1, steps: 1, input_tokens: 0, estimate_usd: 0 }),
    expect.objectContaining({ provider_id: "google-ai-plan", steps: 1, input_tokens: 2, estimate_usd: 0.000006 }),
  ]);
  expect(result.windows[1].totals).toEqual({ ...agy, steps: 6, input_tokens: 52, estimate_usd: 0.000633 });
});

test("ignores non-positive or non-numeric amounts and skips corrupt rows", () => {
  seed(({ session, message }) => {
    session("ses_a");
    message("ses_a", now - hour, step("openai", { input: 10, output: 20 }, 0.5));
    message("ses_a", now - hour, {
      model: { id: "model", providerID: "openai" },
      tokens: { input: "100", output: -5, reasoning: true, cache: { read: null, write: [3] } },
      cost: -1,
    });
    message("ses_a", now - hour, { model: { id: "model", providerID: "openai" }, tokens: "lots", cost: "1" });
    message("ses_a", now - hour, '{"model": {"providerID": "openai"}, "tokens": {"input": 1000');
    message("ses_a", now - hour, "null");
    message("ses_a", now - hour, "42");
  });
  expect(window("24h").providers).toEqual([
    {
      provider_id: "openai",
      sessions: 1,
      subagents: 0,
      steps: 3,
      input_tokens: 10,
      output_tokens: 20,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0.5,
      estimate_usd: 0.5,
      unpriced_tokens: 0,
    },
  ]);
});

test("drops invalid provider IDs and keeps the 16 busiest, sorted by ID", () => {
  seed(({ session, message }) => {
    session("ses_a");
    for (const id of ["Anthropic", "", "a/b", "x".repeat(65), 42, null])
      message("ses_a", now - hour, step(id, { input: 1_000_000 }));
    message("ses_a", now - hour, { tokens: { input: 1_000_000 } });
    message("ses_a", now - hour, step("b00", { cache: { read: 60, write: 40 } }));
    for (let index = 1; index < 13; index++)
      message("ses_a", now - hour, step(`b${String(index).padStart(2, "0")}`, { input: 100 + index }));
    for (const id of ["zz", "yy", "xa", "xb"]) message("ses_a", now - hour, step(id, { output: 5 }));
    message("ses_a", now - hour, step("zz", {}));
    message("ses_a", now - hour, step("aa", { reasoning: 1 }));
    for (let index = 0; index < 10; index++) message("ses_a", now - hour, step("aa", {}));
  });
  const expected = [
    ...Array.from({ length: 13 }, (_, index) => `b${String(index).padStart(2, "0")}`),
    "xa",
    "xb",
    "zz",
  ];
  for (const label of ["24h", "7d"])
    expect(window(label).providers.map((entry) => entry.provider_id)).toEqual(expected);
  expect(byID("24h").get("b00")).toMatchObject({ cache_read_tokens: 60, cache_write_tokens: 40 });
  expect(byID("24h").get("zz")).toMatchObject({ steps: 2, output_tokens: 5 });
});

test("keeps 64-bit totals and exact cents, decodes against the schema, and stays under 32 KiB", () => {
  seed(({ session, message }) => {
    session("ses_a");
    session("ses_b");
    message("ses_a", now - hour, step("anthropic", { input: 50_000_000_000 }, 0.1));
    message("ses_b", now - hour, step("anthropic", { input: 50_000_000_000 }, 0.2));
    message("ses_b", now - 2 * day, step("anthropic", { input: 50_000_000_000 }, 0));
    for (let index = 0; index < 20; index++) {
      const id = `${String(index).padStart(2, "0")}${"p".repeat(62)}`;
      const huge = 9_000_000_000;
      session(`ses_${index}`);
      message(
        `ses_${index}`,
        now - hour,
        step(id, { input: huge, output: huge, reasoning: huge, cache: { read: huge, write: huge } }, 123.456789),
      );
    }
  });
  const result = stats();
  expect(byID("24h").get("anthropic")).toMatchObject({ sessions: 2, input_tokens: 100_000_000_000, cost_usd: 0.3 });
  expect(byID("7d").get("anthropic")).toMatchObject({ sessions: 2, steps: 3, input_tokens: 150_000_000_000 });
  expect(Schema.decodeUnknownSync(ProviderStats)(result)).toEqual(result);
  for (const entry of result.windows) expect(entry.providers).toHaveLength(16);
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(32 * 1024);
});

test("readProviderStats runs the query in a subprocess and relays its errors", async () => {
  const live = Date.now();
  seed(({ session, message }) => {
    session("ses_a");
    message("ses_a", live - hour, step("openai", { input: 3 }, 0.25));
  });
  const signal = new AbortController().signal;
  const result = await readProviderStats(file, signal);
  expect(result.windows.map((entry) => entry.label)).toEqual(["24h", "7d"]);
  for (const entry of result.windows)
    expect(entry.providers).toEqual([expect.objectContaining({ provider_id: "openai", steps: 1, input_tokens: 3 })]);
  expect(Date.parse(result.observed_at)).toBeGreaterThanOrEqual(live);
  const missing = await readProviderStats(path.join(root, "missing", "opencode.db"), signal).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(missing).toMatch(/unable to open/u);
});

test("range-scans session_message through its time_created index even when stats favor session_id indexes", () => {
  const db = new Database(file);
  try {
    db.run("ANALYZE");
    db.run("DELETE FROM sqlite_stat1");
    db.run(`INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
      ('session_message', 'session_message_session_seq_idx', '2000000 400 1'),
      ('session_message', 'session_message_session_type_seq_idx', '2000000 400 150 1'),
      ('session_message', 'session_message_session_time_created_id_idx', '2000000 400 1 1'),
      ('session_message', 'session_message_time_created_idx', '2000000 1'),
      ('session_v2', NULL, '500')`);
    db.run("ANALYZE sqlite_schema");
    const plan = db
      .query<{ detail: string }, [number, number]>(`EXPLAIN QUERY PLAN ${usage}`)
      .all(now - week, now)
      .map((row) => row.detail);
    expect(plan).toEqual([
      "SEARCH session_message USING INDEX session_message_time_created_idx (time_created>? AND time_created<?)",
    ]);
  } finally {
    db.close();
  }
});
