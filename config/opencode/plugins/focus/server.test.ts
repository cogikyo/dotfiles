import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { api, MAX_ROOT_IDS } from "./rpc.ts";
import plugin from "./server.ts";

type ContextEvent = { sessionID: string; agent: string; system: Array<{ type: string; text: string }> };
type ToolDef = { execute: (input: object, context: { sessionID: string }) => Promise<{ content: string }> };
type Session = { id: string; parentID?: string };

const dir = mkdtempSync(path.join(tmpdir(), "focus-"));
const file = path.join(dir, "test.db");
const db = new Database(file, { create: true });
db.run(
  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, metadata TEXT, time_archived INTEGER)",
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

async function harness(kv = new Map<string, unknown>()) {
  const hooks = { beforeWrite: async () => {}, broken: false };
  const commands: unknown[] = [];
  const emitted: unknown[] = [];
  let context!: (event: ContextEvent) => Promise<void>;
  let tool!: ToolDef;
  let handlers!: Record<"states" | "set", (input: object) => Promise<unknown>>;
  const ctx = {
    app: { channel: "test" },
    rpc: Object.assign(() => ({ get: async () => ({ status: "active" }), events: { subscribe: silent } }), {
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
      command: async (command: unknown) => commands.push(command),
    },
    tool: {
      transform: async (edit: (editor: { add: (def: ToolDef) => void }) => void) =>
        edit({ add: (def) => void (tool = def) }),
    },
    event: { subscribe: silent },
  };
  const close = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
  return {
    hooks,
    commands,
    emitted,
    kv,
    at: (id: string) => (kv.get(`root/${id}`) as { at: string }).at,
    context: async (sessionID: string, agent: string) => {
      const event: ContextEvent = { sessionID, agent, system: [] };
      await context(event);
      return event.system.map(({ text }) => text);
    },
    set: async (sessionID: string, on: boolean) => valid(api.methods.set.output, await handlers.set({ sessionID, on })),
    states: async (rootIDs: readonly string[]) =>
      valid(api.methods.states.output, await handlers.states({ rootIDs })).states,
    focus: (sessionID: string) => tool.execute({}, { sessionID }),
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

test("a flip from a child reaches its root, pauses the goal and shows in a batch", async () => {
  await using h = await harness();
  expect(await h.set("ses_worker", true)).toEqual({ root: "ses_root", on: true });
  expect(h.emitted).toEqual([{ root: "ses_root", on: true }]);
  expect(h.commands).toEqual([{ sessionID: "ses_root", name: "goal", text: "pause" }]);
  expect(await h.states(["ses_root", "ses_other", "ses_gone"])).toEqual([
    { root: "ses_root", status: "on", at: h.at("ses_root") },
    { root: "ses_other", status: "off" },
    { root: "ses_gone", status: "unavailable" },
  ]);
  expect(await h.set("ses_root", false)).toEqual({ root: "ses_root", on: false });
  expect(h.commands).toHaveLength(1);
});

test("only the root and its direct verify/decide child see the line, and a failed read means on", async () => {
  await using h = await harness();
  expect(await h.context("ses_root", "collab")).toEqual(["Focus is off."]);
  expect(await h.context("ses_decider", "verify/decide")).toEqual(["Focus is off."]);

  await h.set("ses_root", true);
  const on = `Focus is on since ${h.at("ses_root")}.`;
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

test("the focus tool turns on the root only, and a repeat keeps the first time", async () => {
  await using h = await harness();
  expect((await h.focus("ses_root")).content).toStartWith("Focus is on for this session.");
  const saved = h.kv.get("root/ses_root");
  await h.focus("ses_root");
  expect(h.kv.get("root/ses_root")).toBe(saved);
  expect(h.emitted).toHaveLength(1);
  expect(await h.focus("ses_worker").catch(String)).toContain("only the root session can turn Focus on");
});

test("a flip waits for one in flight in another plugin instance", async () => {
  await using first = await harness();
  await using second = await harness(first.kv);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  first.hooks.beforeWrite = () => {
    started.resolve();
    return release.promise;
  };
  const on = first.focus("ses_root");
  await started.promise;
  const off = second.set("ses_root", false);
  release.resolve();
  await on;
  expect(await off).toEqual({ root: "ses_root", on: false });
  expect(first.kv.size).toBe(0);
  expect(second.emitted).toEqual([{ root: "ses_root", on: false }]);
});
