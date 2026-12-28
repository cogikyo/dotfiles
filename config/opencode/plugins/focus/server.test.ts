import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { since, start } from "../workflow/state.ts";
import { api, MAX_ROOT_IDS } from "./rpc.ts";
import plugin from "./server.ts";

type ContextEvent = { sessionID: string; agent: string; system: Array<{ type: string; text: string }>; tools: object };
type Session = { id: string; parentID?: string };

const dir = mkdtempSync(path.join(tmpdir(), "focus-"));
const file = path.join(dir, "test.db");
const db = new Database(file, { create: true });
db.run(
  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, metadata TEXT, time_archived INTEGER)",
);
db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
const sessions: readonly Session[] = [
  { id: "ses_root" },
  { id: "ses_other" },
  { id: "ses_decider", parentID: "ses_root" },
  { id: "ses_worker", parentID: "ses_root" },
  { id: "ses_grandchild", parentID: "ses_worker" },
];
for (const { id, parentID } of sessions)
  db.run("INSERT INTO session_v2 (id, parent_id, title) VALUES (?, ?, 'Work')", [id, parentID ?? null]);

const was = process.env.OPENCODE_DB;
process.env.OPENCODE_DB = file;
afterAll(() => {
  if (was === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = was;
  db.close();
  rmSync(dir, { recursive: true });
});

async function* silent() {}

const formID = "frm_test";
const at = "2026-01-01T00:00:00.000Z";
const flow = since(
  start(undefined, "One Round: show the result\nFocus · Check the change.\n1 self: Try It: show it"),
  at,
);
function begin() {
  db.run("INSERT OR REPLACE INTO kv VALUES (?, ?)", [
    `plugin:${Buffer.from("workflow", "utf16le").swap16().toString("hex")}:flow/ses_root`,
    JSON.stringify({ ...flow, approval: formID }),
  ]);
}

async function harness(kv = new Map<string, unknown>()) {
  const hooks = { beforeWrite: async () => {}, broken: false };
  const emitted: unknown[] = [];
  let context!: (event: ContextEvent) => Promise<void>;
  let handlers!: Record<"states" | "set", (input: object) => Promise<unknown>>;
  const ctx = {
    app: { channel: "test" },
    rpc: Object.assign(() => ({ events: { subscribe: silent } }), {
      register: async (_api: unknown, map: typeof handlers) => {
        handlers = map;
        return { events: { emit: async (_name: string, data: unknown) => void emitted.push(data) } };
      },
    }),
    storage: {
      get: async (key: string) => kv.get(key),
      set: async (key: string, value: unknown) => {
        await hooks.beforeWrite();
        kv.set(key, value);
      },
      remove: async (key: string) => kv.delete(key),
      scan: async () => {
        if (hooks.broken) throw new Error("storage offline");
        return { entries: [...kv].map(([key, value]) => ({ key, value })) };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = sessions.find(({ id }) => id === sessionID);
        if (!found) throw new Error(`missing ${sessionID}`);
        return found;
      },
      hook: async (_name: string, hook: typeof context) => void (context = hook),
    },
    tool: { transform: async () => {} },
    event: { subscribe: silent },
  };
  const close = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
  return {
    hooks,
    emitted,
    kv,
    context: async (sessionID: string, agent: string) => {
      const event: ContextEvent = { sessionID, agent, system: [], tools: {} };
      await context(event);
      return event.system.map(({ text }) => text);
    },
    exit: async () => valid(api.methods.set.output, await handlers.set({ sessionID: "ses_root", on: false, formID })),
    states: async (rootIDs: readonly string[]) =>
      valid(api.methods.states.output, await handlers.states({ rootIDs })).states,
    [Symbol.asyncDispose]: async () => close?.(),
  };
}

function issues(schema: StandardSchemaV1, value: unknown) {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("expected synchronous schema validation");
  return result.issues;
}

function valid<T>(schema: StandardSchemaV1<unknown, T>, value: unknown) {
  expect(issues(schema, value)).toBeUndefined();
  return value as T;
}

test("states screens root IDs and takes at most 100", () => {
  const { input } = api.methods.states;
  const ids = (length: number) => Array.from({ length }, (_, index) => `ses_root_${index}`);
  expect(issues(input, { rootIDs: ids(MAX_ROOT_IDS) })).toBeUndefined();
  expect(issues(input, { rootIDs: ids(MAX_ROOT_IDS + 1) })).toBeDefined();
  for (const bad of ["", "root_1", "ses_", "ses_../escape", "ses_a/b", "ses_a b", `ses_${"a".repeat(61)}`])
    expect(issues(input, { rootIDs: [bad] })).toBeDefined();
});

test("19 open roots under a closed manager do not inherit its Focus", async () => {
  db.run(`INSERT INTO session_v2 (id, title) VALUES ('ses_manager', '[CLOSED] Manager')`);
  const roots = Array.from({ length: 19 }, (_, index) => `ses_report_${index}`);
  for (const id of roots) db.run(`INSERT INTO session_v2 (id, metadata) VALUES (?, '{"origin":"ses_manager"}')`, [id]);
  await using h = await harness(new Map([["root/ses_manager", { on: true, at: "2026-01-01T00:00:00.000Z" }]]));
  expect(await h.states(roots)).toEqual(roots.map((root) => ({ root, status: "off" })));
});

test("only the root and its direct verify/decide child see the line, and a failed read means on", async () => {
  db.run("DELETE FROM kv");
  await using h = await harness();
  expect(await h.context("ses_root", "collab")).toEqual(["Focus is off."]);
  expect(await h.context("ses_decider", "verify/decide")).toEqual(["Focus is off."]);

  begin();
  const on = `Focus is on since ${at} for this workflow run.`;
  expect(await h.context("ses_root", "collab")).toEqual([`${on} Load the focus skill and follow it.`]);
  expect(await h.context("ses_root", "verify/decide")).toEqual([on]);
  expect(await h.context("ses_decider", "verify/decide")).toEqual([on]);
  expect(await h.context("ses_worker", "build/general")).toEqual([]);
  expect(await h.context("ses_grandchild", "verify/decide")).toEqual([]);

  const unavailable = ["Focus state is unavailable; treat Focus as on."];
  expect(await h.context("ses_missing", "collab")).toEqual(unavailable);
  h.hooks.broken = true;
  expect(await h.context("ses_root", "collab")).toEqual(unavailable);
  expect(await h.context("ses_decider", "verify/decide")).toEqual(unavailable);
  expect(await h.states(["ses_root"])).toEqual([{ root: "ses_root", status: "unavailable" }]);
});

test("leaving the same Focus run twice keeps the first exit", async () => {
  begin();
  await using h = await harness();
  expect(await h.states(["ses_root", "ses_other", "ses_gone"])).toEqual([
    { root: "ses_root", status: "on", at },
    { root: "ses_other", status: "off" },
    { root: "ses_gone", status: "unavailable" },
  ]);
  await h.exit();
  const saved = h.kv.get("root/ses_root");
  await h.exit();
  expect(h.kv.get("root/ses_root")).toBe(saved);
  expect(h.emitted).toEqual([{ root: "ses_root", on: false }]);
});

test("an exit waits for one in flight in another plugin instance", async () => {
  begin();
  await using first = await harness();
  await using second = await harness(first.kv);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  first.hooks.beforeWrite = () => {
    started.resolve();
    return release.promise;
  };
  const pending = first.exit();
  await started.promise;
  const off = second.exit();
  release.resolve();
  await pending;
  expect(await off).toEqual({ root: "ses_root", on: false });
  expect(first.kv.size).toBe(1);
  expect(second.emitted).toEqual([]);
});
