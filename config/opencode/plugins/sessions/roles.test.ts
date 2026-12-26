import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gemini } from "../agy/schema.ts";
import { active, propose, recover, roleOf } from "./roles.ts";
import type { api, Saved } from "./rpc.ts";
import plugin from "./server.ts";

type Change = StandardSchemaV1.InferOutput<typeof api.methods.setRole.input>;
type Save = (change: Change) => Promise<Saved>;
type Session = {
  id: string;
  title?: string;
  time: { archived?: number };
  parentID?: string;
  metadata: Record<string, unknown>;
};
type Tool = {
  name: string;
  input: Schema.Decoder<object>;
  output: Schema.Top;
  execute: (input: object, context: object) => Promise<{ content: string; output: Record<string, unknown> }>;
};
const dir = mkdtempSync(path.join(tmpdir(), "roles-"));
const file = path.join(dir, "test.db");
const db = new Database(file, { create: true });
db.run(
  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, metadata TEXT, time_archived INTEGER, directory TEXT, workspace_id TEXT)",
);
db.run("CREATE TABLE automation(name TEXT, session_id TEXT, action TEXT)");
const was = process.env.OPENCODE_DB;
const state = process.env.XDG_STATE_HOME;
beforeAll(() => {
  process.env.OPENCODE_DB = file;
  process.env.XDG_STATE_HOME = dir;
});
afterAll(() => {
  if (was === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = was;
  if (state === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = state;
  db.close();
  rmSync(dir, { recursive: true });
});

const sessionID = "ses_here";
const title = "Plain Notes";
const owner = propose(sessionID, "owner", title);
const coordinator = propose(sessionID, "coordinator", title);
const change: Change = { sessionID, title, current: null, next: owner };

async function harness(...others: Session[]) {
  const session: Session = { id: sessionID, title, time: {}, metadata: { other: true } };
  const sessions = new Map([session, ...others].map((entry) => [entry.id, entry]));
  db.run("DELETE FROM session_v2");
  for (const entry of sessions.values())
    db.run("INSERT INTO session_v2 (id, parent_id, title) VALUES (?, ?, ?)", [
      entry.id,
      entry.parentID ?? null,
      entry.title ?? null,
    ]);
  const stored = (id: string) => sessions.get(id) ?? session;
  const tools = new Map<string, Tool>();
  const calls: string[] = [];
  const failure = { update: false };
  let save!: Save;
  const ctx = {
    location: { directory: dir },
    app: { channel: "dev" },
    storage: { scan: async () => ({ entries: [] }) },
    model: { list: async () => ({ data: [] }) },
    rpc: Object.assign(() => ({}), {
      register: async (_api: unknown, handlers: { setRole: Save }) => {
        save = handlers.setRole;
      },
    }),
    session: {
      get: async ({ sessionID: id }: { sessionID: string }) => {
        const found = stored(id);
        return { ...found, time: { ...found.time }, metadata: { ...found.metadata } };
      },
      update: async (input: { sessionID: string; title?: string; metadata: Record<string, unknown> }) => {
        calls.push(input.metadata.roleModel === null ? "pending" : "update");
        const found = stored(input.sessionID);
        if (input.title !== undefined) found.title = input.title;
        if (failure.update) throw new Error("Metadata write failed");
        found.metadata = input.metadata;
      },
      hook: async () => {},
    },
    tool: {
      transform: async (fn: (editor: { add: (def: Tool) => void; update: () => void }) => void) =>
        fn({ add: (def) => tools.set(def.name, def), update: () => {} }),
    },
    event: { async *subscribe() {} },
  };
  const close = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
  const tool = tools.get("session_role")!;
  return {
    save,
    tool,
    role: async (input: object, caller = sessionID, context: object = {}) => {
      const result = await tool.execute(Schema.decodeUnknownSync(tool.input)(input), {
        sessionID: caller,
        agent: "collab",
        ...context,
      });
      expect(Schema.is(tool.output)(result.output)).toBe(true);
      return result;
    },
    session,
    stored,
    calls,
    failure,
    [Symbol.asyncDispose]: async () => {
      await close?.();
    },
  };
}

test("a closed root keeps its historical role without activating the mode", () => {
  const session = { id: sessionID, title, time: {}, metadata: { sessionRole: owner } };
  expect(active(session)).toEqual(owner);
  expect(roleOf(session)).toBe("owner");
  session.title = "[CLOSED] Old";
  expect(active(session)).toBeUndefined();
  expect(roleOf(session)).toBe("owner");
});

test("stale identity, title, role, closed and child sessions cannot save", async () => {
  await using h = await harness();
  expect(await h.save({ ...change, sessionID: "ses_other" })).toBe("stale");
  expect(await h.save({ ...change, next: { ...owner, root: "ses_other" } })).toBe("stale");
  expect(await h.save({ ...change, next: propose(sessionID, "owner", "123") })).toBe("stale");
  expect(await h.save({ ...change, title: "Earlier" })).toBe("stale");
  expect(await h.save({ ...change, current: coordinator })).toBe("stale");
  h.session.parentID = "ses_parent";
  expect(await h.save(change)).toBe("stale");
  h.session.parentID = undefined;
  h.session.time.archived = 1;
  expect(await h.save(change)).toBe("stale");
  delete h.session.time.archived;
  h.session.metadata.closed = true;
  expect(await h.save(change)).toBe("stale");
  delete h.session.metadata.closed;
  h.session.title = "[CLOSED] Notes";
  expect(await h.save({ ...change, title: h.session.title })).toBe("stale");
  expect(h.calls).toEqual([]);
});

test("fork metadata cannot authorize a change on behalf of the original root", async () => {
  await using h = await harness();
  const inherited = { ...owner, root: "ses_original" };
  h.session.metadata.sessionRole = inherited;
  expect(recover(h.session)).toBeUndefined();
  expect(await h.save({ ...change, current: inherited })).toBe("stale");
  expect(await h.save(change)).toBe("saved");
  expect(recover(h.session)).toEqual(owner);
  expect(h.calls).toEqual(["update", "pending"]);
});

test.each([null, propose(sessionID, "task", "New task"), propose(sessionID, "owner", "Other")])(
  "clearing, assigning a Contributor or editing the scope saves the role: %j",
  async (next) => {
    await using h = await harness();
    h.session.metadata.sessionRole = owner;
    expect(await h.save({ ...change, current: owner, next })).toBe("saved");
    expect(h.calls).toEqual(next?.role === "contributor" ? ["update", "pending"] : ["update"]);
    const placement = next?.role === "contributor" ? { roleModel: null } : {};
    expect(h.session.metadata).toEqual(next ? { other: true, sessionRole: next, ...placement } : { other: true });
    if (!next) expect(h.session.title).toBe(title);
  },
);

test.each([coordinator, propose(sessionID, "ongoing", "Desk")])(
  "a second save from the same reading is stale: %j",
  async (next) => {
    await using h = await harness();
    expect(await h.save(change)).toBe("saved");
    expect(h.calls).toEqual(["update", "pending"]);
    const edit = { ...change, current: owner, next, title: h.session.title };
    expect(await Promise.all([h.save(edit), h.save(edit)])).toEqual(["saved", "stale"]);
    expect(h.calls).toEqual(["update", "pending", "update", "pending"]);
  },
);

test("a partial title update is unconfirmed and a retry saves the role", async () => {
  await using h = await harness();
  h.failure.update = true;
  expect(await h.save(change)).toBe("unconfirmed");
  expect(h.session.title).toBe("PLAINNOTES");
  expect(h.calls).toEqual(["update"]);
  h.failure.update = false;
  expect(await h.save({ ...change, title: h.session.title })).toBe("saved");
  expect(recover(h.session)).toEqual(owner);
  expect(h.calls).toEqual(["update", "update", "pending"]);
});

const peer = (id: string, label: string, extra: Partial<Session> = {}): Session => ({
  id,
  title: label,
  time: {},
  metadata: {},
  ...extra,
});

const clear = (target: string) => ({ sessionID: target, role: null });

async function refusal(work: Promise<unknown>) {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test("session_role assigns, changes the term and clears another root", async () => {
  await using h = await harness(peer("ses_peer", "Release Work"));
  const task = await h.role({ sessionID: "ses_peer", role: "contributor", term: "task", scope: "Release Work" });
  expect(task.output).toEqual({
    sessionID: "ses_peer",
    role: "contributor",
    term: "task",
    scope: "Release Work",
    title: "Release Work",
    renamed: false,
  });
  expect(recover(h.stored("ses_peer"))).toEqual(propose("ses_peer", "task", "Release Work"));
  const ongoing = await h.role({ sessionID: "ses_peer", role: "contributor", term: "ongoing", scope: "Release Work" });
  expect(ongoing.output).toMatchObject({ term: "ongoing", title: "Release Work", renamed: false });
  expect(h.stored("ses_peer").title).toBe("Release Work");
  const cleared = await h.role({ sessionID: "ses_peer", role: null });
  expect(cleared.output).toEqual({ sessionID: "ses_peer", role: null, title: "Release Work", renamed: false });
  expect(cleared.content).toStartWith("Cleared the role");
  expect(h.stored("ses_peer").metadata).toEqual({});
  expect(h.calls).toEqual(["update", "pending", "update", "pending", "update"]);
});

test("session_role renames a mismatched title by the naming rule, and repeats write nothing", async () => {
  await using h = await harness();
  const first = await h.role({ sessionID, role: "owner", scope: title, requested: true });
  expect(first.output).toEqual({ sessionID, role: "owner", scope: title, title: "PLAINNOTES", renamed: true });
  expect(first.content).toContain("renamed to: PLAINNOTES");
  const repeat = await h.role({ sessionID, role: "owner", scope: title, requested: true });
  expect(repeat.output).toMatchObject({ title: "PLAINNOTES", renamed: false });
  expect(h.calls).toEqual(["update", "pending"]);
  const pm = await h.role({ sessionID, role: "coordinator", scope: "Release PM" });
  expect(pm.output).toMatchObject({ role: "coordinator", scope: "Release", title: "RELEASE PM", renamed: true });
  expect(h.session.metadata).toEqual({
    other: true,
    sessionRole: propose(sessionID, "coordinator", "Release"),
    roleModel: null,
  });
  expect(h.calls).toEqual(["update", "pending", "update", "pending"]);
});

test("session_role compares and sets, so a change between its read and write is stale", async () => {
  await using h = await harness();
  const [won, lost] = await Promise.allSettled([
    h.role({ sessionID, role: "owner", scope: title, requested: true }),
    h.role({ sessionID, role: "coordinator", scope: title, requested: true }),
  ]);
  expect(won.status).toBe("fulfilled");
  expect(lost.status === "rejected" && String(lost.reason)).toMatch(/is stale/);
  expect(recover(h.session)).toEqual(owner);
  expect(h.calls).toEqual(["update", "pending"]);
  h.failure.update = true;
  expect(await refusal(h.role({ sessionID, role: null }))).toMatch(/couldn't confirm/);
});

test("session_role refuses child and automation callers and closed, archived, child or hidden targets", async () => {
  await using h = await harness(
    peer("ses_child", "Child", { parentID: sessionID }),
    peer("ses_aut_run_1", "Run"),
    peer("ses_closed", "[CLOSED] Old"),
    peer("ses_research", "[RESEARCH] Survey"),
    peer("ses_archived", "Archived", { time: { archived: 1 } }),
    peer("ses_hidden", "[REFUSALS] Private"),
  );
  const callers = await Promise.all([
    refusal(h.role(clear(sessionID), "ses_child")),
    refusal(h.role(clear(sessionID), "ses_aut_run_1")),
    refusal(h.role(clear(sessionID), sessionID, { automation: { id: "aut_code" } })),
  ]);
  for (const reason of callers) expect(reason).toMatch(/only top-level sessions/);
  expect(await refusal(h.role(clear("ses_child")))).toMatch(/is a child session/);
  expect(await refusal(h.role(clear("ses_closed")))).toMatch(/ses_closed is closed$/);
  expect(await refusal(h.role(clear("ses_research")))).toMatch(/ses_research is research$/);
  expect(await refusal(h.role(clear("ses_archived")))).toMatch(/closed or archived/);
  expect(await refusal(h.role(clear("ses_hidden")))).toMatch(/refusals flag/);
  expect(
    await refusal(h.role({ sessionID: "ses_hidden", role: "owner", scope: "Private", requested: true }, "ses_hidden")),
  ).toBe(undefined);
  expect(h.calls).toEqual(["update", "pending"]);
});

test("session_role takes term only for contributor, needs a scope unless clearing and checks the naming rule", async () => {
  await using h = await harness();
  expect(gemini(h.tool.input)?.type).toBe("object");
  const decode = Schema.decodeUnknownSync(h.tool.input);
  for (const input of [{ sessionID, role: "manager" }, { sessionID: "not a session", role: null }, { sessionID }])
    expect(() => decode(input)).toThrow();
  const cases = [
    [{ sessionID, role: "owner", term: "task", scope: title }, /`term` applies only to contributor/],
    [{ sessionID, role: null, term: "ongoing" }, /`term` applies only to contributor/],
    [{ sessionID, role: "contributor", scope: title }, /needs `term`/],
    [{ sessionID, role: "owner" }, /`scope` is required/],
    [{ sessionID, role: "owner", scope: "123", requested: true }, /uppercase and lowercase/],
    [{ sessionID, role: "coordinator", scope: "PM", requested: true }, /name before PM/],
  ] as const;
  await Promise.all(cases.map(async ([input, reason]) => expect(await refusal(h.role(input))).toMatch(reason)));
  expect(h.calls).toEqual([]);
});
