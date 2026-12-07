import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DateTime, Effect, Logger, Scope } from "effect";
import { marker, type Turn } from "./check.ts";
import plugin from "./server.ts";

type Message = Turn["messages"][number];
type Note = { readonly text: string; readonly metadata?: Record<string, unknown>; readonly resume?: boolean };
type Hook = (event: unknown) => Effect.Effect<unknown>;
type Execute = (input: unknown, context: unknown) => Effect.Effect<{ readonly content: unknown }, unknown>;

const dir = mkdtempSync(path.join(tmpdir(), "question-"));
const sessionID = "ses_a";
const ASK = "Built it.\n\nShould I push it?";
const DONE = "Built and pushed.";
const RECEIPT = "Queued. Now write your full reply.";

afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
const id = () => `msg_${++seq}`;
const user = (): Message => ({ id: id(), type: "user", content: [{ type: "text", text: "go" }] });
const reply = (text: string): Message => ({
  id: id(),
  type: "assistant",
  agent: "collab",
  content: [{ type: "text", text }],
});
const queuedCall = (): Message => ({
  id: id(),
  type: "assistant",
  agent: "collab",
  content: [
    { type: "tool", name: "question", state: { status: "completed", content: [{ type: "text", text: RECEIPT }] } },
  ],
});

function database(name: string, tables = true) {
  const file = path.join(dir, `${name}.db`);
  const db = new Database(file, { create: true });
  if (tables) {
    db.run("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, title TEXT, time_suspended INTEGER)");
    db.run(
      "CREATE TABLE session_inbox (id INTEGER PRIMARY KEY, session_id TEXT, type TEXT, payload TEXT, time_created INTEGER, enqueued_seq INTEGER)",
    );
    db.run("INSERT INTO session_v2 (id, title) VALUES (?1, 'WORK')", [sessionID]);
  }
  return { file, db };
}

function host(name: string, tables = true) {
  const { file, db } = database(name, tables);
  const world = {
    file,
    messages: [] as Message[],
    notes: [] as Note[],
    logs: [] as { readonly level: string; readonly message: unknown }[],
    broken: false,
    archived: false,
    ask: (_input: unknown, _context: unknown): Effect.Effect<{ content: unknown; metadata?: unknown }, unknown> =>
      Effect.succeed({ content: "User answered: yes", metadata: { answers: [["yes"]] } }),
    enqueue(payload: object) {
      db.run("INSERT INTO session_inbox (session_id, type, payload, time_created) VALUES (?1, 'synthetic', ?2, ?3)", [
        sessionID,
        JSON.stringify(payload),
        Date.now() - 60_000,
      ]);
    },
    deliver() {
      for (const { payload } of db
        .query<{ payload: string }, []>("SELECT payload FROM session_inbox ORDER BY id")
        .all()) {
        const { metadata } = JSON.parse(payload) as { metadata?: Record<string, unknown> };
        world.messages.push({ id: id(), type: "synthetic", metadata });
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
  let execute: Execute | undefined;
  const logger = Logger.layer([Logger.make(({ logLevel, message }) => world.logs.push({ level: logLevel, message }))]);
  const ctx = {
    app: { channel: "test" },
    rpc: Object.assign(() => ({ state: () => Effect.succeed({ flow: undefined }) }), { register: () => Effect.void }),
    tool: {
      hook: (name: string, fn: Hook) => Effect.sync(() => hooks.set(name, fn)),
      transform: (fn: (editor: unknown) => void) =>
        Effect.sync(() =>
          fn({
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
      get: () =>
        Effect.sync(() => ({
          id: sessionID,
          title: "WORK",
          time: {
            busy: DateTime.makeUnsafe(Date.now() - 1_000),
            ...(world.archived && { archived: DateTime.makeUnsafe(Date.now()) }),
          },
        })),
      context: () =>
        world.broken ? Effect.fail(new Error("context unavailable")) : Effect.sync(() => [...world.messages]),
      synthetic: (input: Note & { readonly description?: string }) =>
        Effect.sleep("5 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              world.notes.push(input);
              world.enqueue(input);
            }),
          ),
        ),
      wait: () => Effect.void,
      hook: (name: string, fn: Hook) => Effect.sync(() => hooks.set(name, fn)),
    },
  };
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(module.default.effect(ctx as never).pipe(Effect.provideService(Scope.Scope, scope)));
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect.pipe(Effect.provide(logger)));
  return {
    idle: (background: readonly unknown[] = []) => run(hooks.get("experimental.idle")!({ sessionID, background })),
    ask: async () => {
      const callID = `call_${++seq}`;
      await run(hooks.get("execute.before")!({ tool: "question", id: callID }));
      const context = { sessionID, messageID: id(), id: callID };
      return run(execute!({ questions: [{ question: "Push?" }] }, context));
    },
  };
}

const fresh = async (name: string) =>
  (await import(`./server.ts?${name}=${seq}`)) as { readonly default: typeof plugin };

const checks = (world: World) => world.notes.filter((note) => note.metadata?.state === marker.state);
const states = (world: World) => world.notes.map((note) => note.metadata?.state);

beforeEach(() => {
  seq += 100;
});

describe("idle hook", () => {
  test("opens a queued form first and adds no check", async () => {
    const world = host("queued");
    const instance = await load(world);
    expect(await instance.ask()).toEqual({ content: expect.stringMatching(/^Queued\./) });
    world.messages.push(user(), queuedCall(), reply(ASK));
    await instance.idle();
    expect(states(world)).toEqual(["answered"]);
  });

  test("a dismissal neither wakes the session nor triggers a check", async () => {
    const world = host("dismissed");
    world.ask = () => Effect.die({ _tag: "QuestionTool.CancelledError" });
    const instance = await load(world);
    await instance.ask();
    world.messages.push(user(), queuedCall(), reply(ASK));
    await instance.idle();
    await Effect.runPromise(Effect.sleep("20 millis"));
    expect(world.notes.map((note) => [note.metadata?.state, note.resume])).toEqual([["dismissed", false]]);
  });

  test("waiting mail withdraws the form and resumes the session", async () => {
    const world = host("withdrawn");
    world.ask = () => Effect.never;
    const instance = await load(world);
    await instance.ask();
    world.messages.push(user(), queuedCall(), reply(ASK));
    world.enqueue({ text: "mail", metadata: { source: "mail", urgent: true } });
    await instance.idle();
    expect(world.notes.map((note) => [note.metadata?.state, note.resume])).toEqual([["withdrawn", undefined]]);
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
    world.messages.push(queuedCall(), reply(ASK));
    await instance.idle();
    expect(states(world)).toEqual([marker.state, "answered"]);
    expect(world.logs.filter((log) => log.level === "Warn")).toEqual([]);
  });

  test("a clean ending adds nothing", async () => {
    const world = host("clean");
    const instance = await load(world);
    world.messages.push(user(), reply(DONE));
    await instance.idle();
    expect(world.notes).toEqual([]);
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
    await old.ask();
    const next = await load(world, await fresh("new"));
    world.messages.push(user(), queuedCall(), reply(ASK));
    await next.idle();
    expect(checks(world).map((note) => note.resume)).toEqual([false]);
    world.deliver();
    await next.ask();
    world.messages.push(queuedCall(), reply(ASK));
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
