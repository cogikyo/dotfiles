import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ai, ToolDefinition } from "@opencode/ai";
import { model as googleInteractions } from "@opencode/ai/providers/google/interactions";
import { compileRequest } from "@opencode/ai/testing";
import { Tool } from "@opencode/schema/tool";
import { Goal } from "@opencode/schema/goal";
import { DateTime, Cause, Effect, Exit, Logger, Schema, Scope, Stream } from "effect";
import { propose } from "../sessions/roles.ts";
import { api as sessions } from "../sessions/rpc.ts";
import parking from "../sessions/server.ts";
import { link, start, type Flow } from "../workflow/state.ts";
import { asked } from "./asked.ts";
import { marker, type Turn } from "./check.ts";
import plugin from "./server.ts";
import { description as questionsDescription, Input as QuestionsInput } from "./tool.ts";

type TestPart = NonNullable<Turn["messages"][number]["content"]>[number] & {
  readonly state?: {
    readonly status: string;
    readonly input?: Readonly<Record<string, unknown>>;
    readonly content?: readonly { readonly type: string; readonly text?: string }[];
    readonly metadata?: Readonly<Record<string, unknown>>;
  };
};
type Message = Omit<Turn["messages"][number], "content"> & {
  readonly content?: readonly TestPart[];
  readonly skills?: readonly { readonly id: string; readonly name: string }[];
  readonly skill?: string;
  readonly name?: string;
  readonly status?: string;
};
type Note = {
  readonly id?: string;
  readonly text: string;
  readonly description?: string;
  readonly metadata?: Record<string, unknown>;
  readonly resume?: boolean;
  readonly delivery?: "steer" | "queue";
};
type Hook = (event: unknown) => Effect.Effect<unknown>;
type Execute = (input: unknown, context: unknown) => Effect.Effect<{ readonly content: unknown }, unknown>;
type RpcHandler = (input: unknown, context: unknown) => Effect.Effect<unknown, unknown>;

const dir = mkdtempSync(path.join(tmpdir(), "question-"));
const sessionID = "ses_a";
const ASK = "Built it.\n\nShould I push it?";
const DONE = "Built and pushed.";

const prevStateHome = process.env.XDG_STATE_HOME;
const prevOpencodeDB = process.env.OPENCODE_DB;
beforeAll(() => {
  process.env.XDG_STATE_HOME = path.join(dir, "state");
});
afterAll(() => {
  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = prevStateHome;
  if (prevOpencodeDB === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = prevOpencodeDB;
  rmSync(dir, { recursive: true, force: true });
});

let fixtures: Scope.Closeable;
let seq = 0;
const id = () => `msg_${++seq}`;
const user = (): Message => ({ id: id(), type: "user", content: [{ type: "text", text: "go" }] });
const reply = (text: string): Message => ({
  id: id(),
  type: "assistant",
  agent: "collab",
  content: [{ type: "text", text }],
});

const makeQuestions = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ question: `Question ${index + 1}?` }));

const skillCall = (
  name: string,
  opts: { status?: string; tool?: string; via?: "metadata" | "native" } = {},
): Message => {
  const status = opts.status ?? "completed";
  const tool = opts.tool ?? "skill";
  const via = opts.via ?? "metadata";
  return {
    id: id(),
    type: "assistant",
    agent: "collab",
    content: [
      {
        type: "tool",
        name: tool,
        ...(via === "native" ? { native: { metadata: { name } } } : {}),
        state: {
          status,
          input: via === "metadata" ? { id: name } : {},
          ...(via === "metadata" ? { metadata: { name } } : {}),
        },
      },
    ],
  };
};

function database(name: string, tables = true) {
  const file = path.join(dir, `${name}.db`);
  const db = new Database(file, { create: true });
  Effect.runSync(
    Scope.addFinalizer(
      fixtures,
      Effect.sync(() => db.close()),
    ),
  );
  if (tables) {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, directory TEXT, workspace_id TEXT,
        time_suspended INTEGER, time_busy INTEGER, time_idle INTEGER, time_archived INTEGER, revert TEXT, metadata TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT);
      CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, data TEXT);
      CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, payload TEXT, delivery TEXT,
        wake_on_restart INTEGER, enqueued_seq INTEGER, time_created INTEGER);
      CREATE TABLE automation (id TEXT, session_id TEXT, name TEXT, status TEXT, next_due_at INTEGER, action TEXT);
    `);
    db.run("INSERT INTO session_v2 (id, title, directory) VALUES (?, 'Release Work', ?)", [sessionID, dir]);
  }
  return { file, db };
}

function host(name: string, tables = true) {
  const { file, db } = database(name, tables);
  const world = {
    file,
    db,
    notified: Promise.withResolvers<void>(),
    kv: new Map<string, unknown>(),
    messages: [] as Message[],
    notes: [] as Note[],
    logs: [] as { readonly level: string; readonly message: unknown }[],
    broken: false,
    archived: false,
    title: "Release Work",
    metadata: {} as Record<string, unknown>,
    peers: new Map<string, { location: { directory: string }; title: string; metadata: Record<string, unknown> }>(),
    unpark: (_input: unknown): Effect.Effect<unknown, unknown> => Effect.die("sessions is not loaded"),
    goal: null as { status: string; updatedAt: number } | null,
    flow: undefined as Flow | undefined,
    ask: (_input: unknown, _context: unknown): Effect.Effect<{ content: unknown; metadata?: unknown }, unknown> =>
      Effect.succeed({ content: "User answered: yes", metadata: { answers: [["yes"]] } }),
    enqueue({ id: messageID = id(), text, description, metadata, delivery = "steer", resume }: Note, at = Date.now()) {
      db.run("INSERT INTO session_inbox VALUES (?, ?, 'synthetic', ?, ?, ?, ?, ?)", [
        messageID,
        sessionID,
        JSON.stringify({ text, description, metadata }),
        delivery,
        Number(resume !== false),
        ++seq,
        at,
      ]);
    },
    deliver() {
      for (const { id: messageID, payload } of db
        .query<{ id: string; payload: string }, []>("SELECT id, payload FROM session_inbox ORDER BY enqueued_seq")
        .all()) {
        const { metadata } = JSON.parse(payload) as { metadata?: Record<string, unknown> };
        world.messages.push({ id: messageID, type: "synthetic", metadata });
      }
      db.run("DELETE FROM session_inbox");
    },
  };
  return world;
}

type World = ReturnType<typeof host>;

async function load(world: World, module: { readonly default: typeof plugin } = { default: plugin }) {
  process.env.OPENCODE_DB = world.file;
  const hooks = new Map<string, Hook>();
  const tools = new Map<string, { readonly execute: Execute }>();
  let handlers: Record<string, RpcHandler> = {};
  let execute: Execute | undefined;
  const logger = Logger.layer([Logger.make(({ logLevel, message }) => world.logs.push({ level: logLevel, message }))]);
  const ctx = {
    app: { channel: "test" },
    location: { directory: dir },
    permission: { list: () => Effect.succeed([]) },
    storage: {
      get: (key: string) => Effect.sync(() => world.kv.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void world.kv.set(key, value)),
      remove: (key: string) => Effect.sync(() => void world.kv.delete(key)),
      scan: ({ prefix }: { prefix?: string }) =>
        Effect.sync(() => ({
          entries: [...world.kv]
            .filter(([key]) => !prefix || key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        })),
    },
    event: {
      subscribe: () => Stream.empty,
    },
    rpc: Object.assign(
      (definition: { id: string }) => {
        if (definition.id === Goal.Definition.id) return { get: () => Effect.succeed(world.goal) };
        if (definition.id === sessions.id) return { unpark: world.unpark };
        return { state: () => Effect.succeed({ flow: world.flow }) };
      },
      {
        register: (_api: unknown, found: Record<string, RpcHandler>) =>
          Effect.sync(() => {
            handlers = found;
            return { events: { emit: () => Effect.void }, dispose: Effect.void };
          }),
      },
    ),
    tool: {
      hook: (name: string, fn: Hook) => Effect.sync(() => hooks.set(name, fn)),
      transform: (fn: (editor: unknown) => void) =>
        Effect.sync(() =>
          fn({
            add: (tool: { name: string; execute: Execute }) => tools.set(tool.name, tool),
            update: (_name: string, edit: (tool: { description: string; execute: Execute }) => void) => {
              const tool = {
                description: "",
                execute: (input: unknown, context: unknown) => world.ask(input, context),
              };
              edit(tool);
              execute = tool.execute;
            },
          }),
        ),
    },
    session: {
      form: { list: () => Effect.succeed([]) },
      get: ({ sessionID: target }: { sessionID: string }) =>
        Effect.sync(() => ({
          id: target,
          location: { directory: dir },
          title: world.title,
          metadata: world.metadata,
          ...(target !== sessionID && { outcome: "succeeded" }),
          time: {
            busy: DateTime.makeUnsafe(Date.now() - 1_000),
            ...(target !== sessionID && { idle: DateTime.makeUnsafe(Date.now()) }),
            ...(world.archived && { archived: DateTime.makeUnsafe(Date.now()) }),
          },
          ...world.peers.get(target),
        })),
      context: () =>
        world.broken ? Effect.fail(new Error("context unavailable")) : Effect.sync(() => [...world.messages]),
      synthetic: (input: Note) =>
        Effect.sleep("5 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              world.notes.push(input);
              world.enqueue(input);
              world.notified.resolve();
            }),
          ),
        ),
      wait: () => Effect.void,
      hook: (name: string, fn: Hook) => Effect.sync(() => hooks.set(name, fn)),
    },
  };
  const scope = Scope.forkUnsafe(fixtures);
  await Effect.runPromise(module.default.effect(ctx as never).pipe(Effect.provideService(Scope.Scope, scope)));
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect.pipe(Effect.provide(logger)));
  const askExit = async (count: number) => {
    const callID = `call_${++seq}`;
    const messageID = id();
    const input = { questions: makeQuestions(count) };
    world.db.run("INSERT INTO session_message VALUES (?, ?, ?, 'assistant', '{\"content\":[]}')", [
      messageID,
      sessionID,
      ++seq,
    ]);
    world.db.run("INSERT OR REPLACE INTO event_sequence VALUES (?, ?)", [sessionID, ++seq]);
    await run(hooks.get("execute.before")!({ tool: "question", id: callID }));
    const exit = await run(Effect.exit(execute!(input, { sessionID, messageID, id: callID })));
    if (Exit.isSuccess(exit)) {
      const part = {
        type: "tool",
        name: "question",
        id: callID,
        state: { status: "completed", input, content: [{ type: "text", text: String(exit.value.content) }] },
      };
      world.db.run("INSERT INTO session_part VALUES (?, ?, 0, 'tool', ?, ?)", [
        messageID,
        sessionID,
        callID,
        JSON.stringify(part),
      ]);
      world.messages.push({ id: messageID, type: "assistant", agent: "collab", content: [part] });
    }
    return { callID, exit };
  };
  return {
    stop: () => run(Scope.close(scope, Exit.void)),
    idle: (background: readonly unknown[] = []) => run(hooks.get("experimental.idle")!({ sessionID, background })),
    ask: async (count = 1) => {
      const { exit } = await askExit(count);
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    },
    askExit,
    askLedger: (messageID: string, extra: object = {}) =>
      run(
        tools
          .get("questions")!
          .execute(
            { ask: [{ header: "Push", text: "Push it?", context: "Built and checked.", ...extra }] },
            { sessionID, messageID, id: `call_${++seq}` },
          ),
      ),
    answerLedger: (by: string, question: string, text: string) =>
      run(
        tools
          .get("questions")!
          .execute({ answer: { id: question, text } }, { sessionID: by, messageID: id(), id: `call_${++seq}` }),
      ),
    rpc: async (method: string, input: object) => {
      const exit = await Effect.runPromiseExit(
        handlers[method]!(input, {
          error: (type: string, message: string, data: unknown) => ({ type, message, data }),
        }).pipe(Effect.provide(logger)),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const reason = exit.cause.reasons[0];
      if (reason && Cause.isFailReason(reason)) return reason.error;
      throw exit.cause;
    },
  };
}

const fresh = async (name: string) =>
  (await import(`./server.ts?${name}=${seq}`)) as { readonly default: typeof plugin };

const checks = (world: World) => world.notes.filter((note) => note.metadata?.state === marker.state);
const states = (world: World) => world.notes.map((note) => note.metadata?.state);

beforeEach(() => {
  fixtures = Scope.makeUnsafe();
  seq += 100;
});
afterEach(() => Effect.runPromise(Scope.close(fixtures, Exit.void)));

// No app stands behind these answers, so nothing could vouch for them.
void mock.module("./confirm.ts", () => ({ confirmed: async () => true }));

describe("idle hook", () => {
  test("opens a queued form first and adds no check", async () => {
    const world = host("queued");
    const instance = await load(world);
    world.messages.push(user());
    expect(await instance.ask()).toEqual({ content: expect.stringMatching(/^Queued\./) });
    world.messages.push(reply(ASK));
    await instance.idle();
    expect(states(world)).toEqual(["answered"]);
  });

  test("a dismissal neither wakes the session nor triggers a check", async () => {
    const world = host("dismissed");
    world.ask = () => Effect.die({ _tag: "QuestionTool.CancelledError" });
    const instance = await load(world);
    world.messages.push(user());
    await instance.ask();
    world.messages.push(reply(ASK));
    await instance.idle();
    await world.notified.promise;
    expect(world.notes.map((note) => [note.metadata?.state, note.resume])).toEqual([["dismissed", false]]);
  });

  test("waiting urgent mail leaves the form open and preserves the answer", async () => {
    const world = host("urgent");
    const opened = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    world.ask = () =>
      Effect.promise(async () => {
        opened.resolve();
        const text = await answer.promise;
        return { content: text, metadata: { answers: [[text]] } };
      });
    const instance = await load(world);
    world.messages.push(user());
    await instance.ask();
    world.messages.push(reply(ASK));
    world.enqueue({ text: "mail", metadata: { source: "mail", level: "urgent" } }, Date.now() - 60_000);
    const idle = instance.idle();
    await opened.promise;
    expect(world.notes).toEqual([]);
    answer.resolve("Keep it local");
    await idle;
    expect(world.notes.map((note) => [note.metadata?.state, note.metadata?.answers, note.resume])).toEqual([
      ["answered", [["Keep it local"]], undefined],
    ]);
  });

  test("corrects a missed ask once, then warns without the ask text", async () => {
    const world = host("bounded");
    const instance = await load(world);
    world.messages.push(user(), reply(ASK));
    await instance.idle();
    expect(checks(world).map((note) => [note.metadata?.messageID, note.resume])).toEqual([
      [world.messages[1]?.id, false],
    ]);
    world.deliver();
    world.messages.push(reply(ASK));
    await instance.idle();
    expect(checks(world)).toHaveLength(1);
    const warnings = world.logs.filter((log) => log.level === "Warn");
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).toContain(world.messages.at(-1)?.id ?? "none");
    expect(JSON.stringify(warnings)).not.toContain("push it");
  });

  test("a correction that asks through the form opens it", async () => {
    const world = host("corrected");
    const instance = await load(world);
    world.messages.push(user(), reply(ASK));
    await instance.idle();
    world.deliver();
    await instance.ask();
    world.messages.push(reply(ASK));
    await instance.idle();
    expect(states(world)).toEqual([marker.state, "answered"]);
    expect(world.logs.filter((log) => log.level === "Warn")).toEqual([]);
  });

  test("only an assigned root Owner, PM or Maintainer may stand by", async () => {
    const owner = propose(sessionID, "owner", "Release");
    const cases = [
      ["unassigned", undefined, false],
      ["contributor", propose(sessionID, "task", "Release"), false],
      ["fork", { ...owner, root: "ses_parent" }, false],
      ["coordinator", propose(sessionID, "coordinator", "Release"), true],
      ["ongoing", propose(sessionID, "ongoing", "Release"), true],
      ["owner", owner, true],
    ] as const;
    for (const [name, role, standby] of cases) {
      const world = host(name);
      world.title = name === "owner" ? "Release Work" : "WORK";
      world.metadata = { sessionRole: role };
      const instance = await load(world);
      world.messages.push(user(), reply("Standing by for PM."));
      await instance.idle();
      expect(checks(world)).toHaveLength(standby ? 0 : 1);
    }
  });

  test("an Owner gets no check while a subagent runs and a ready step nudge on the next idle after it returns", async () => {
    const world = host("owner-active");
    world.metadata = { sessionRole: propose(sessionID, "owner", "Release") };
    world.flow = link(
      start(undefined, "Release\n1 build/general openai/model: Build\n2 self: Check readiness\n  after: none"),
      "ses_build",
      1,
    );
    const instance = await load(world);
    world.messages.push(user(), reply("Standing by."));
    await instance.idle([{ sessionID, kind: "subagent", childSessionID: "ses_build", agent: "build/general" }]);
    expect(checks(world)).toHaveLength(0);
    await instance.idle();
    expect(checks(world)[0]?.text).toContain("Ready unstarted steps: 2.");
  });

  test("nudges a local-only finish with actual step phases, then warns without retry", async () => {
    const world = host("local-only");
    world.flow = link(
      start(
        undefined,
        `Release
1 build/general openai/model: Check
2 self: Commit
  after: none
3 you: Approve rollout
  after: none`,
      ),
      "ses_returned",
      1,
    );
    const instance = await load(world);
    world.messages.push(user(), reply("Done locally. Nothing was pushed or deployed."));
    await instance.idle([{ sessionID, kind: "shell" }]);
    expect(checks(world)).toHaveLength(1);
    expect(checks(world)[0]?.text).toContain("Ready unstarted steps: 2.");
    expect(checks(world)[0]?.text).toContain("Returned results to check: 1.");
    expect(checks(world)[0]?.text).toContain("Ready `you` steps: 3.");
    expect(checks(world)[0]?.text).toContain("authorize nothing");
    world.deliver();
    world.messages.push(reply(DONE));
    await instance.idle();
    expect(checks(world)).toHaveLength(1);
    expect(JSON.stringify(world.logs)).toContain("Idle failure");
  });

  test("leaves active goals and their terminal transitions to the native stop hook", async () => {
    const world = host("goal");
    const instance = await load(world);
    world.messages.push(user(), reply(DONE));
    for (const status of ["active", "complete", "paused"]) {
      world.goal = { status, updatedAt: Date.now() };
      await instance.idle();
    }
    expect(world.notes).toEqual([]);
    world.goal = { status: "complete", updatedAt: 1 };
    world.messages.push(user(), reply(DONE));
    await instance.idle();
    expect(checks(world)).toHaveLength(1);
  });

  test("newer admitted input wins over the check", async () => {
    const world = host("pending");
    const instance = await load(world);
    world.messages.push(user(), reply(ASK));
    world.enqueue({ text: "mail", metadata: { source: "mail" } });
    await instance.idle();
    expect(world.notes).toEqual([]);
  });

  test("holds on unknown state", async () => {
    const unreadable = host("unreadable", false);
    const first = await load(unreadable);
    unreadable.messages.push(user(), reply(ASK));
    await first.idle();
    expect(unreadable.notes).toEqual([]);
    const broken = host("broken");
    const second = await load(broken);
    broken.broken = true;
    broken.messages.push(user(), reply(ASK));
    await second.idle();
    expect(broken.notes).toEqual([]);
    expect(broken.logs.some((log) => log.level === "Error")).toBe(true);
  });

  test("overlapping hooks across a reload admit one check", async () => {
    const world = host("overlap");
    const [old, next] = await Promise.all([load(world, await fresh("old")), load(world, await fresh("new"))]);
    world.messages.push(user(), reply(ASK));
    await Promise.all([old.idle(), next.idle()]);
    expect(checks(world)).toHaveLength(1);
  });

  test("after a reload, an orphaned receipt gets one check and a live entry opens its form", async () => {
    const world = host("reload");
    const old = await load(world, await fresh("old"));
    world.messages.push(user());
    await old.ask();
    await old.stop();
    const next = await load(world, await fresh("new"));
    world.messages.push(reply(ASK));
    await next.idle();
    expect(checks(world).map((note) => note.resume)).toEqual([false]);
    world.deliver();
    await next.ask();
    world.messages.push(reply(ASK));
    await next.idle();
    expect(states(world)).toEqual([marker.state, "answered"]);
  });

  test("skips a natively archived session", async () => {
    const world = host("archived");
    const instance = await load(world);
    world.archived = true;
    world.messages.push(user(), reply(ASK));
    await instance.idle();
    expect(world.notes).toEqual([]);
  });
});

describe("question cap", () => {
  test("rejects 3+ questions without recommended, clears asked, and allows a follow-up call", async () => {
    const world = host("cap-refuse");
    const instance = await load(world);
    world.messages.push(user(), skillCall("workflow"), skillCall("recommended", { status: "error" }));
    const { callID, exit } = await instance.askExit(3);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(asked.has(callID)).toBe(false);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons[0];
      expect(failure?._tag).toBe("Fail");
      if (failure?._tag === "Fail") {
        expect(failure.error).toBeInstanceOf(Tool.Error);
        if (failure.error instanceof Tool.Error) {
          expect(failure.error.message).toContain("Ask at most 2 questions per turn (got 3)");
          expect(failure.error.message).toContain("`recommended`");
        }
      }
    }
    expect(await instance.ask(2)).toEqual({ content: expect.stringMatching(/^Queued\./) });
    world.messages.push(reply(ASK));
    await instance.idle();
    expect(states(world)).toEqual(["answered"]);
  });

  test("allows 3+ questions when recommended loaded via skill tool, legacy native metadata, user attachment, or skill message", async () => {
    const cases: [string, Message][] = [
      ["skill-tool", skillCall("recommended")],
      ["skill-native", skillCall("recommended", { via: "native" })],
      ["legacy-mcp", skillCall("recommended", { tool: "mcp_opencode_skill", via: "native" })],
      ["user-skills", { id: id(), type: "user", skills: [{ id: "recommended", name: "recommended" }] }],
      ["skill-message", { id: id(), type: "skill", skill: "recommended", name: "recommended" }],
    ];
    for (const [label, message] of cases) {
      const world = host(`cap-${label}`);
      const instance = await load(world);
      world.messages.push(user(), message);
      expect(await instance.ask(3)).toEqual({ content: expect.stringMatching(/^Queued\./) });
      await instance.idle();
    }
  });

  test("rejects 3+ questions again after compaction drops recommended from context", async () => {
    const world = host("cap-compacted");
    const instance = await load(world);
    world.messages.push(user(), skillCall("recommended"));
    expect(await instance.ask(3)).toEqual({ content: expect.stringMatching(/^Queued\./) });
    await instance.idle();

    world.messages = [{ id: id(), type: "compaction", status: "completed" }, user()];
    const { callID, exit } = await instance.askExit(4);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(asked.has(callID)).toBe(false);
  });
});

describe("ledger", () => {
  test("three racing answers settle once, and both losers name the winner", async () => {
    const world = host("race");
    const instance = await load(world);
    const question = /qst_\w+/.exec(String((await instance.askLedger(id())).content))?.[0] ?? "";
    const [tui, phone, tool] = await Promise.all([
      instance.rpc("answer", { id: question, session: sessionID, text: "from the desk", via: "tui" }),
      instance.rpc("answer", { id: question, session: sessionID, text: "from the phone", via: "phone" }),
      instance.answerLedger("ses_b", question, "from a session"),
    ]);
    const Stored = Schema.Struct({
      settled: Schema.Struct({ by: Schema.String, via: Schema.optionalKey(Schema.String) }),
    });
    const LostError = Schema.Struct({
      type: Schema.Literal("lost"),
      data: Schema.Record(Schema.String, Schema.Unknown),
    });
    const { settled } = Schema.decodeUnknownSync(Stored)(world.kv.get(`q/${question}`));
    const winner = settled.by === "user" ? `Cullyn (${settled.via === "phone" ? "phone" : "desk"})` : settled.by;
    const won = [tui, phone].filter((result) => result && typeof result === "object" && "question" in result);
    const lost = [tui, phone].filter(Schema.is(LostError));
    const toolWon = String(tool.content).startsWith("Answered");
    expect(won.length + (toolWon ? 1 : 0)).toBe(1);
    for (const result of lost) expect(result.data).toMatchObject(settled);
    if (!toolWon) expect(String(tool.content)).toContain(`already answered by ${winner}`);
    expect(lost.length + (toolWon ? 0 : 1)).toBe(2);
    await world.notified.promise;
  });
});

test("his pick on an approval card releases a session blocked on an open session in another directory", async () => {
  const world = host("unpark");
  const [target, blocker] = ["ses_target", "ses_blocker"];
  const location = { directory: "/elsewhere" };
  const wake = { kind: "blocked", on: blocker, condition: "previews are private" };
  const park = { why: "Private previews", next: "Build the list", wake, resume: true, at: 1_000, by: target };
  world.peers.set(target, { location, title: "Session Previews", metadata: { park } });
  world.peers.set(blocker, { location, title: "Preview Hosting", metadata: {} });
  for (const [peer, { title, metadata }] of world.peers)
    world.db.run("INSERT INTO session_v2 (id, title, directory, metadata) VALUES (?, ?, ?, ?)", [
      peer,
      title,
      location.directory,
      JSON.stringify(metadata),
    ]);
  const woken: Note[] = [];
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {};
  process.env.OPENCODE_DB = world.file;
  const peer = (sessionID: string) => ({ id: sessionID, time: {}, ...world.peers.get(sessionID)! });
  const close = await Effect.runPromise(
    Effect.promise(async () =>
      parking.setup({
        app: { channel: "test" },
        storage: { scan: async () => ({ entries: [] }) },
        location: { directory: dir, project: { id: "project" } },
        rpc: { register: async (_api: unknown, found: typeof handlers) => void (handlers = found) },
        experimental: { automation: {} },
        tool: { transform: async () => {} },
        event: { async *subscribe() {} },
        session: {
          hook: async () => {},
          get: async ({ sessionID }: { sessionID: string }) => peer(sessionID),
          update: async ({ sessionID, metadata }: { sessionID: string; metadata: Record<string, unknown> }) =>
            void world.peers.set(sessionID, { ...peer(sessionID), metadata }),
          synthetic: async (note: Note) => void woken.push(note),
        },
      } as never),
    ),
  );
  world.unpark = (input) => Effect.promise(() => handlers.unpark!(input, {}));
  const instance = await load(world);
  const options = [{ label: "Restart it" }, { label: "Leave it parked" }];
  const { content } = await instance.askLedger(id(), {
    approval: true,
    options,
    unpark: { choice: "Restart it", session: target },
  });
  const question = /qst_\w+/.exec(String(content))?.[0];
  await instance.rpc("answer", { id: question!, session: sessionID, choices: ["Restart it"], via: "tui" });
  await world.notified.promise;
  await close?.();
  expect(world.peers.get(target)?.metadata.park).toBeUndefined();
  expect(woken).toMatchObject([{ sessionID: target, resume: true }]);
  expect(world.notes).toHaveLength(1);
});

describe("questions tool", () => {
  test("its input compiles through Google Interactions for Neon without allOf", async () => {
    const doc = Schema.toJsonSchemaDocument(QuestionsInput, { onExcessProperty: "error" });
    const inputSchema = Object.keys(doc.definitions).length ? { ...doc.schema, $defs: doc.definitions } : doc.schema;
    const request = ai.request({
      model: googleInteractions("gemini-4-neon", { apiKey: "test" }),
      messages: [{ role: "user", content: "hi" }],
      tools: [new ToolDefinition({ name: "questions", description: questionsDescription, inputSchema })],
    });
    const compiled = await Effect.runPromise(compileRequest(request));
    const Body = Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          parameters: Schema.Struct({
            type: Schema.String,
            properties: Schema.Record(Schema.String, Schema.Unknown),
          }),
        }),
      ),
    });
    const { tools } = Schema.decodeUnknownSync(Body)(compiled.body);
    const parameters = tools[0]?.parameters;
    expect(compiled.protocol).toBe("google-interactions");
    expect(parameters?.type).toBe("object");
    expect(Object.keys(parameters?.properties ?? {})).toEqual(["ask", "answer", "close", "list", "read", "keep"]);
    expect(JSON.stringify(parameters)).not.toContain("allOf");
  });

  test("validates context cap, prose walls and bold markup without false-positiving on code or read markers", async () => {
    const world = host("context-shape");
    const instance = await load(world);
    const ask = (extra: object) => instance.askLedger(id(), extra);

    const exact650 = `${Array.from({ length: 6 }, () => `- ${"a".repeat(105)}`).join("\n")}aaa`;
    expect(Array.from(exact650).length).toBe(650);
    expect(
      await ask({
        context: `${exact650} https://example.com/${"x".repeat(200)} ![shot](https://example.com/${"y".repeat(200)}.png)`,
      }),
    ).toMatchObject({ content: expect.stringMatching(/^Asked /) });
    expect(
      await ask({
        context: `${"a".repeat(130)}\n\n${"b".repeat(130)}\n\n[Read this first](https://lab.cogikyo.com/sessions/html/${"a".repeat(64)})`,
      }),
    ).toMatchObject({ content: expect.stringMatching(/^Asked /) });
    expect(
      await ask({
        context: "Check `src/**/*.ts` and `lib/**/*.ts`.\n\n````md\n**allowed in fence**\n````",
      }),
    ).toMatchObject({ content: expect.stringMatching(/^Asked /) });

    expect(await ask({ context: `${exact650}a` }).catch(String)).toContain("651 non-URL characters (limit 650)");
    expect(await ask({ context: `${"a".repeat(261)}\n- Checked` }).catch(String)).toContain(
      "261-character paragraph (limit 260)",
    );
    expect(
      await ask({ context: `${"a".repeat(80)}\n\n${"b".repeat(80)}\n\n${"c".repeat(80)}` }).catch(String),
    ).toContain("3 prose paragraphs without a list");
    expect(await ask({ context: "See **https://example.com/a**" }).catch(String)).toContain("- Label: point");
    expect(await ask({ context: "Updated `src/**/*.ts` for **`done`**." }).catch(String)).toContain("raw asterisks");
  });
});
