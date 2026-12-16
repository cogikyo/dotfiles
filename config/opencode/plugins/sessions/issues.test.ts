import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Resolution, Resolve } from "./issues.ts";
import plugin from "./server.ts";

type Session = {
  id: string;
  parentID?: string;
  fork?: { sessionID: string };
  title: string;
  time: { busy?: number; idle?: number };
  metadata?: Record<string, unknown>;
};
type Tool = {
  name: string;
  input: typeof Resolve;
  output: typeof Resolution;
  options: { namespace: string; codemode: boolean };
  execute: (input: typeof Resolve.Type, context: { sessionID: string }) => Promise<{ output: typeof Resolution.Type }>;
};

const sessionID = "ses_past";
const first = { sessionID, issue: "Lost draft", evidence: "abc123: draft survives dismissal", remaining: true };
const last = { sessionID, issue: "Wrong default", evidence: "def456: selector test passed", remaining: false };

const dir = mkdtempSync(join(tmpdir(), "issues-"));
const file = join(dir, "store.db");
const db = new Database(file);
db.run("CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY, seq INTEGER)");
db.run("INSERT INTO event_sequence VALUES (?, 0)", [sessionID]);
const advance = () => db.run("UPDATE event_sequence SET seq = seq + 1 WHERE aggregate_id = ?", [sessionID]);
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(afterWrite?: (past: Session) => void) {
  const caller: Session = { id: "ses_sweep", title: "Improve", time: { busy: 2 } };
  const past: Session = {
    id: sessionID,
    title: "[RESEARCH,FIX,ISSUES,REVIEWME,TODO] Old session",
    time: { busy: 2, idle: 3 },
    metadata: { pinned: true, nested: { list: [1, null] } },
  };
  const hidden = { id: "ses_hidden", title: "[REFUSALS] Hidden", time: {} };
  const child = { id: "ses_child", parentID: hidden.id, title: "Child", time: {} };
  const sessions = new Map([caller, past, hidden, child].map((session) => [session.id, session]));
  const writes: Partial<Session>[] = [];
  const tools = new Map<string, Tool>();
  let failTitle = false;
  const ctx = {
    app: { channel: "local" },
    rpc: { register: async () => undefined },
    session: {
      get: async ({ sessionID: id }: { sessionID: string }) => {
        const session = sessions.get(id);
        if (!session) throw new Error("unknown session");
        return structuredClone(session);
      },
      update: async ({ sessionID: id, ...change }: { sessionID: string } & Partial<Session>) => {
        expect(id).toBe(past.id);
        if (change.title && failTitle) {
          failTitle = false;
          throw new Error("title write failed");
        }
        writes.push(change);
        Object.assign(past, change);
        advance();
        afterWrite?.(past);
      },
      hook: async () => undefined,
    },
    event: { subscribe: async function* () {} },
    tool: {
      transform: async (fn: (editor: { add: (tool: Tool) => void }) => void) =>
        fn({ add: (tool) => tools.set(tool.name, tool) }),
    },
  };
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = file;
  try {
    await Effect.runPromise(Effect.promise(async () => Reflect.apply(plugin.setup, plugin, [ctx])));
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
  }
  const tool = tools.get("session_resolve");
  if (!tool) throw new Error("missing session_resolve");
  const run = async (input: unknown) => {
    const result = await tool.execute(Schema.decodeUnknownSync(tool.input)(input), { sessionID: caller.id });
    return Schema.decodeUnknownSync(tool.output)(result.output);
  };
  return { past, caller, run, writes, tool, failNextTitle: () => void (failTitle = true) };
}

test("the Code Mode tool serializes partial and final fixes and preserves other flags and metadata", async () => {
  const { run, tool, past, writes } = await setup();
  expect(tool.options).toEqual({ namespace: "opencode", codemode: true });
  const before = structuredClone(past);
  expect(await Promise.all([run(first), run(last)])).toEqual([
    { sessionID, recorded: true, remaining: true },
    { sessionID, recorded: true, remaining: false },
  ]);
  const a = { root: sessionID, issue: first.issue, evidence: first.evidence, at: expect.any(Number) };
  const b = {
    root: sessionID,
    issue: last.issue,
    evidence: last.evidence,
    at: expect.any(Number),
    clearSeq: expect.any(Number),
  };
  expect(writes).toEqual([
    { metadata: { ...before.metadata, issueResolutions: [a] } },
    { metadata: { ...before.metadata, issueResolutions: [a, b] } },
    { title: "[RESEARCH,FIX,REVIEWME,TODO] Old session" },
  ]);
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: false });
  expect(await run(first)).toEqual({ sessionID, recorded: false, remaining: false });
  expect(writes).toHaveLength(3);
});

test("an old resolution never clears a remaining or newly raised ISSUES flag", async () => {
  const { past, run, writes } = await setup();
  past.title = "[CLOSED,ISSUES] Legacy";
  delete past.metadata;
  await run(first);
  expect(await run({ ...first, issue: "LOST DRAFT", remaining: false })).toEqual({
    sessionID,
    recorded: false,
    remaining: true,
  });
  expect(writes).toHaveLength(1);
  expect(past.title).toBe("[CLOSED,ISSUES] Legacy");
  await run(last);
  expect(past.title).toBe("[CLOSED] Legacy");
  past.title = "[CLOSED,ISSUES] Legacy";
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: true });
  expect(past.title).toBe("[CLOSED,ISSUES] Legacy");
  await run({ ...last, issue: "Wrong default after reopening" });
  expect(past).toHaveProperty("metadata.issueResolutions.length", 3);
  expect(past.title).toBe("[CLOSED] Legacy");
});

test("a visible fork can settle an issue even when its source resolved one of the same name", async () => {
  const { past, run, caller } = await setup();
  past.title = "[ARCHIVED,ISSUES] Fork";
  past.fork = { sessionID: caller.id };
  past.metadata = { issueResolutions: [{ root: caller.id, issue: last.issue, evidence: "Other fix", at: 1 }] };
  expect(await run(last)).toEqual({ sessionID, recorded: true, remaining: false });
  expect(past.title).toBe("[ARCHIVED] Fork");
  expect(past.metadata.issueResolutions).toHaveLength(2);
});

const rejection = (work: Promise<unknown>) => work.catch((error: unknown) => String(error));

test("only the exact pending final fix retries a failed title write, once", async () => {
  const { past, run, writes, failNextTitle } = await setup();
  const title = past.title;
  await run(first);
  failNextTitle();
  expect(await rejection(run(last))).toMatch(/title write failed/);
  expect(past.title).toBe(title);
  expect(past.metadata?.issueResolutions).toHaveLength(2);
  const unchanged = { sessionID, recorded: false, remaining: true };
  expect(await run({ ...last, remaining: true })).toEqual(unchanged);
  expect(await run({ ...last, evidence: "different proof" })).toEqual(unchanged);
  expect(await run({ ...last, issue: last.issue.toUpperCase() })).toEqual(unchanged);
  expect(await run({ ...first, remaining: false })).toEqual(unchanged);
  expect(writes).toHaveLength(2);
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: false });
  expect(past.title).toBe("[RESEARCH,FIX,REVIEWME,TODO] Old session");
  expect(past.metadata?.issueResolutions).toHaveLength(2);
  past.title = title;
  advance();
  expect(await run(last)).toEqual(unchanged);
  expect(past.title).toBe(title);
  expect(writes).toHaveLength(3);
});

test("a newer event invalidates an interrupted settlement even when title and activity look identical", async () => {
  const { run, writes, failNextTitle } = await setup();
  failNextTitle();
  expect(await rejection(run(last))).toMatch(/title write failed/);
  advance();
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: true });
  expect(writes).toHaveLength(1);
});

test("an unacknowledged successful rename consumes the intent before a new flag is raised", async () => {
  const { past, run, writes } = await setup((session) => {
    if (!session.title.includes("ISSUES")) throw new Error("lost reply");
  });
  const title = past.title;
  expect(await rejection(run(last))).toMatch(/lost reply/);
  expect(past.title).toBe("[RESEARCH,FIX,REVIEWME,TODO] Old session");
  past.title = title;
  advance();
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: true });
  expect(writes).toHaveLength(2);
});

test("a concurrent event between evidence and rename stops both the write and any later retry", async () => {
  const { run, writes } = await setup(advance);
  expect(await rejection(run(last))).toMatch(/session changed/);
  expect(await run(last)).toEqual({ sessionID, recorded: false, remaining: true });
  expect(writes).toHaveLength(1);
});

test.each(["caller", "past"] as const)("rejects a child, hidden root or hidden fork as %s", async (side) => {
  const h = await setup();
  const session = h[side];
  session.parentID = side === "caller" ? h.past.id : h.caller.id;
  expect(await rejection(h.run(last))).toMatch(/top-level/);
  delete session.parentID;
  session.fork = { sessionID: "ses_child" };
  expect(await rejection(h.run(last))).toMatch(/refusals/);
  delete session.fork;
  session.title = "[CLOSED,ISSUES,REFUSALS] Hidden";
  expect(await rejection(h.run(last))).toMatch(/refusals/);
  expect(h.writes).toHaveLength(0);
});

test.each(["Active", "[ISSUES] Flags only", "[CLOSED,OTHER,ISSUES] Invalid"])("rejects %s", async (title) => {
  const { past, run, writes } = await setup();
  past.title = title;
  expect(await rejection(run(last))).toMatch(/closing state/);
  expect(writes).toHaveLength(0);
});

test("rejects self, busy, unflagged and malformed targets without writes", async () => {
  const { past, caller, run, writes } = await setup();
  expect(await rejection(run({ ...last, sessionID: caller.id }))).toMatch(/different session/);
  past.title = "[CLOSED,FIX] No issues";
  expect(await rejection(run(last))).toMatch(/needs ISSUES/);
  past.title = "[CLOSED,ISSUES] Legacy";
  past.time.busy = 4;
  expect(await rejection(run(last))).toMatch(/busy/);
  past.time.idle = 5;
  past.metadata = { issueResolutions: [{ wrong: true }] };
  expect(await rejection(run(last))).toMatch(/invalid resolution history/);
  expect(writes).toHaveLength(0);
});

test("a concurrent refusal after saving evidence prevents the final title write", async () => {
  const { run, writes } = await setup((past) => {
    past.title = "[RESEARCH,ISSUES,REFUSALS] Hidden";
  });
  expect(await rejection(run(last))).toMatch(/refusals/);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toHaveProperty("metadata.issueResolutions.length", 1);
});

test("requires a short issue, evidence and explicit remaining decision", async () => {
  const { tool } = await setup();
  const decode = Schema.decodeUnknownSync(tool.input);
  for (const invalid of [
    { issue: " " },
    { issue: "a".repeat(121) },
    { evidence: "" },
    { evidence: "raw\ntranscript" },
    { evidence: "a".repeat(241) },
    { remaining: undefined },
    { remaining: "false" },
  ])
    expect(() => decode({ ...last, ...invalid })).toThrow();
});
