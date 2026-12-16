import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spent } from "../lanes/pick.ts";
import { writeProviderCache } from "../usage/cache.ts";
import { HOUR_MS, WEEK_MS } from "../usage/types.ts";
import { build, parks } from "./wake.ts";

const originalCacheHome = process.env.XDG_CACHE_HOME;
const root = mkdtempSync(path.join(tmpdir(), "sessions-wake-"));
let suiteIndex = 0;
let dbPath = "";

const catalog = [
  {
    providerID: "google-ai-plan",
    id: "gemini-4-neon",
    variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
  },
  {
    providerID: "openai",
    id: "gpt-6.2-astra",
    variants: [{ id: "high" }],
  },
  {
    providerID: "anthropic-personal",
    id: "claude-opus-5-5",
    variants: [{ id: "xhigh" }],
  },
] as const;

const listModels = async () => catalog;

async function rejection(work: Promise<unknown>) {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

afterAll(() => {
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalCacheHome;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  suiteIndex += 1;
  const dir = path.join(root, `case-${suiteIndex}`);
  process.env.XDG_CACHE_HOME = path.join(dir, "cache");
  await fs.mkdir(process.env.XDG_CACHE_HOME, { recursive: true });
  dbPath = path.join(dir, "opencode.db");
  const db = new Database(dbPath);
  db.run(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      directory TEXT NOT NULL,
      metadata TEXT
    )
  `);
  db.close();
});

function insertCouncilPark(id: string, title: string, seats: string[]) {
  insertPark(id, title, { kind: "council", seats }, true);
}

function insertPark(id: string, title: string, wake: object, resume = false) {
  const db = new Database(dbPath);
  const park = { why: "waiting", next: "run review", wake, resume, at: Date.now(), by: "ses_pm" };
  db.query("INSERT INTO session_v2 (id, parent_id, title, directory, metadata) VALUES (?1, NULL, ?2, ?3, ?4)").run(
    id,
    title,
    "/home/cullyn/dotfiles",
    JSON.stringify({ park }),
  );
  db.close();
}

async function seedOpenUsage(now: number) {
  await writeProviderCache("openai", {
    account: "council",
    fetchedAt: now,
    usage: {
      id: "openai",
      label: "OpenAI",
      windows: [
        { label: "H", usedPercent: 20, resetAt: new Date(now + 2 * HOUR_MS).toISOString(), period: 5 * HOUR_MS },
        { label: "W", usedPercent: 30, resetAt: new Date(now + 3 * 24 * HOUR_MS).toISOString(), period: WEEK_MS },
      ],
    },
  });
}

test("valid untracked google-ai-plan seat passes build and wakes when tracked seats are open", async () => {
  const now = Date.now();
  await seedOpenUsage(now);

  const built = await build(
    {
      why: "council wait",
      next: "run council",
      wake: { kind: "council", seats: ["google-ai-plan/gemini-4-neon#xhigh", "openai/gpt-6.2-astra"] },
    },
    "ses_pm",
    listModels,
  );
  expect(built.wake).toEqual({
    kind: "council",
    seats: ["google-ai-plan/gemini-4-neon#xhigh", "openai/gpt-6.2-astra"],
  });
  expect(await spent("google-ai-plan/gemini-4-neon", catalog)).toBeUndefined();

  insertCouncilPark("ses_open", "Valid Council", ["google-ai-plan/gemini-4-neon", "openai/gpt-6.2-astra"]);
  const rows = await parks(dbPath, listModels, "council");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: "ses_open", due: true, because: "council seats open" });
});

test("unlisted gemini seat is rejected at build and stays due: false when read from persisted park", async () => {
  expect(
    await rejection(
      build(
        {
          why: "council wait",
          next: "run council",
          wake: { kind: "council", seats: ["agy/gemini-4-neon"] },
        },
        "ses_pm",
        listModels,
      ),
    ),
  ).toMatch(/agy\/gemini-4-neon is not an available model/);

  insertCouncilPark("ses_unlisted", "Unlisted Gemini Council", ["agy/gemini-4-neon"]);
  const rows = await parks(dbPath, listModels, "council");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: "ses_unlisted",
    due: false,
    because: "agy/gemini-4-neon: agy/gemini-4-neon is not an available model",
  });
});

test("misspelled provider and invalid variant are rejected at build and never wake persisted parks", async () => {
  expect(
    await rejection(
      build({ why: "typo", next: "run", wake: { kind: "council", seats: ["gogle/foo"] } }, "ses_pm", listModels),
    ),
  ).toMatch(/gogle\/foo is not an available model/);

  expect(
    await rejection(
      build(
        { why: "bad variant", next: "run", wake: { kind: "council", seats: ["google-ai-plan/gemini-4-neon#bogus"] } },
        "ses_pm",
        listModels,
      ),
    ),
  ).toMatch(/has no bogus variant/);

  insertCouncilPark("ses_typo", "Typo Council", ["gogle/foo"]);
  insertCouncilPark("ses_variant", "Bad Variant Council", ["google-ai-plan/gemini-4-neon#bogus"]);
  const rows = await parks(dbPath, listModels, "council");
  const byID = new Map(rows.map((row) => [row.id, row]));
  expect(byID.get("ses_typo")).toMatchObject({
    due: false,
    because: "gogle/foo: gogle/foo is not an available model",
  });
  expect(byID.get("ses_variant")?.due).toBe(false);
  expect(byID.get("ses_variant")?.because).toContain("has no bogus variant");
});

test("pooled claude seat validates against anthropic accounts and model list failures fail closed", async () => {
  const built = await build(
    { why: "claude wait", next: "run", wake: { kind: "council", seats: ["claude/claude-opus-5-5#xhigh"] } },
    "ses_pm",
    listModels,
  );
  expect(built.wake).toEqual({ kind: "council", seats: ["claude/claude-opus-5-5#xhigh"] });

  insertCouncilPark("ses_fail", "Catalog Down", ["google-ai-plan/gemini-4-neon"]);
  const rows = await parks(
    dbPath,
    async () => {
      throw new Error("model catalog offline");
    },
    "council",
  );
  expect(rows[0]).toMatchObject({ id: "ses_fail", due: false, because: "model catalog offline" });
});

test("soak wakes like time, defaults resume to false, and filters on its own kind", async () => {
  const built = await build(
    { why: "24h tally", next: "count after", wake: { kind: "soak", at: "2026-12-10T22:00:00Z" } },
    "ses_pm",
    listModels,
  );
  expect(built.wake).toEqual({ kind: "soak", at: Date.parse("2026-12-10T22:00:00Z") });
  expect(built.resume).toBe(false);

  const now = Date.now();
  insertPark("ses_soaked", "Soaked", { kind: "soak", at: now - HOUR_MS });
  insertPark("ses_soaking", "Soaking", { kind: "soak", at: now + HOUR_MS });
  insertPark("ses_timed", "Timed", { kind: "time", at: now - HOUR_MS });
  const rows = await parks(dbPath, listModels, "soak");
  const byID = new Map(rows.map((row) => [row.id, row]));
  expect(rows).toHaveLength(2);
  expect(byID.get("ses_soaked")?.due).toBe(true);
  expect(byID.get("ses_soaking")).toMatchObject({ due: false });
  expect(byID.get("ses_soaking")?.because).toStartWith("soak · until ");
});

function insertSession(id: string, title: string) {
  const db = new Database(dbPath);
  db.query("INSERT INTO session_v2 (id, parent_id, title, directory, metadata) VALUES (?1, NULL, ?2, ?3, NULL)").run(
    id,
    title,
    "/home/cullyn/dotfiles",
  );
  db.close();
}

test("dependency trims its condition and PM-reviewed holds default resume to false", async () => {
  const dependency = await build(
    { why: "needs QA", next: "ship", wake: { kind: "dependency", on: "  team confirms QA \n" } },
    "ses_pm",
    listModels,
  );
  expect(dependency.wake).toEqual({ kind: "dependency", on: "team confirms QA" });
  expect(dependency.resume).toBe(false);

  const kinds = ["manual", "work", "personal", "backburner"] as const;
  await Promise.all(
    kinds.map(async (kind) => {
      const input = { why: "later", next: "do it", wake: { kind } };
      const built = await build(input, "ses_pm", listModels);
      expect(built.wake).toEqual({ kind });
      expect(built.resume).toBe(false);
      expect((await build({ ...input, resume: true }, "ses_pm", listModels)).resume).toBe(true);
    }),
  );

  const approved = await build(
    { why: "needs QA", next: "ship", wake: { kind: "dependency", on: "team confirms QA" }, resume: true },
    "ses_pm",
    listModels,
  );
  expect(approved.resume).toBe(true);
});

test("blank dependency conditions are rejected at build", async () => {
  for (const on of ["", "   ", "\n\t"])
    expect(
      await rejection(build({ why: "needs QA", next: "ship", wake: { kind: "dependency", on } }, "ses_pm", listModels)),
    ).toBe("session_park: a dependency wake needs `on`, the condition it waits for");
});

test("PM-reviewed holds are never due and filter on their own kind", async () => {
  const now = Date.now();
  insertPark("ses_manual", "Manual", { kind: "manual" });
  insertPark("ses_dependency", "Dependency", { kind: "dependency", on: "team confirms QA" }, true);
  insertPark("ses_work", "Work", { kind: "work" }, true);
  insertPark("ses_personal", "Personal", { kind: "personal" });
  insertPark("ses_backburner", "Backburner", { kind: "backburner" });
  insertPark("ses_timed", "Timed", { kind: "time", at: now - HOUR_MS });

  const rows = await parks(dbPath, listModels);
  const byID = new Map(rows.map((row) => [row.id, row]));
  expect(rows).toHaveLength(6);
  expect(byID.get("ses_manual")).toMatchObject({
    due: false,
    because: "manual: ready to revisit",
  });
  expect(byID.get("ses_dependency")).toMatchObject({
    due: false,
    because: "waiting for confirmation: team confirms QA",
  });
  expect(byID.get("ses_work")).toMatchObject({
    due: false,
    because: "waiting for Cullyn to say he's back on paid work",
  });
  expect(byID.get("ses_personal")).toMatchObject({
    due: false,
    because: "waiting for Cullyn to say he's on personal time",
  });
  expect(byID.get("ses_backburner")).toMatchObject({
    due: false,
    because: "backburner: pair with related work",
  });
  expect(byID.get("ses_timed")?.due).toBe(true);

  const kinds = ["manual", "dependency", "work", "personal", "backburner"] as const;
  await Promise.all(
    kinds.map(async (kind) => {
      const filtered = await parks(dbPath, listModels, kind);
      expect(filtered.map((row) => row.id)).toEqual([`ses_${kind}`]);
    }),
  );
});

test("blocked still waits on a session ID and wakes once the blocker closes or is gone", async () => {
  insertSession("ses_peer", "Peer Work");
  insertSession("ses_done", "[CLOSED] Done Work");
  insertPark("ses_waiting", "Waiting", { kind: "blocked", on: "ses_peer" });
  insertPark("ses_closed", "Closed Blocker", { kind: "blocked", on: "ses_done" });
  insertPark("ses_gone", "Gone Blocker", { kind: "blocked", on: "ses_missing" });

  const rows = await parks(dbPath, listModels, "blocked");
  const byID = new Map(rows.map((row) => [row.id, row]));
  expect(rows).toHaveLength(3);
  expect(byID.get("ses_waiting")).toMatchObject({ due: false, because: "waiting on Peer Work" });
  expect(byID.get("ses_closed")).toMatchObject({ due: true, because: "blocker closed" });
  expect(byID.get("ses_gone")).toMatchObject({ due: true, because: "blocker gone" });
});
