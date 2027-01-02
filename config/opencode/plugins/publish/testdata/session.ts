import { Database } from "bun:sqlite";
import { expect, onTestFinished } from "bun:test";
import { Agent, Tool } from "@opencode/plugin/effect";
import type { SessionPrompt } from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stored } from "../../sessions/snooze/key.ts";
import { digest } from "../item.ts";
import { form } from "../offer.ts";
import { type Entry, registerOffer, release, type Run } from "../pending.ts";
import { saves } from "../saved.ts";
import { watch } from "../server.ts";
import { type Ship, ships } from "../set.ts";
import { prompt } from "../yes.ts";

function stub<T extends object>(fields: Partial<Record<keyof T, unknown>>): T;
function stub(fields: object) {
  return new Proxy(fields, {
    get(target, key) {
      if (!Reflect.has(target, key)) throw new Error(`Unexpected host access: ${String(key)}`);
      return Reflect.get(target, key);
    },
  });
}

const callContext = (sessionID: Session.ID, name: string): Tool.Context => ({
  sessionID,
  messageID: SessionMessage.ID.make(`msg_${name}`),
  id: Tool.CallID.make(`call_${name}`),
  agent: Agent.ID.make("collab"),
  progress: () => Effect.void,
  tool: { call: () => Effect.die("Unexpected tool call") },
});

export function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "publish-"));
  const file = join(directory, "db");
  const db = new Database(file);
  const sessionID = Session.ID.create();
  const context = callContext(sessionID, "offer");
  const effect = {
    type: "deploy",
    target: "preview",
    body: "Package: Preview\nRefresh preview\n\nSteps:\n- Deploy\n\nRisks: none known\n\nDetails:\nrelease-77",
  } as const;
  const input = { effects: [effect, { ...effect, target: "preview worker" }] };
  const call = {
    id: context.id,
    type: "tool",
    name: "publish",
    state: { status: "completed", input, metadata: { handoff: "publish" } },
  };
  const entry: Entry = {
    context,
    file,
    directory,
    input,
    busy: 1,
    startedAt: 2,
    offered: true,
    sequence: 2,
    rows: input.effects.map((action, i) => ({
      effect: action,
      item: { target: action.target, body: action.body, id: `i${i + 1}`, kind: "deploy", ask: false },
    })),
    owner: stub<Run>({ owned: new Set<Entry>(), closed: false }),
    signal: Deferred.makeUnsafe(),
    withdrawal: Deferred.makeUnsafe(),
    stop: Deferred.makeUnsafe(),
  };
  onTestFinished(() => {
    release(entry);
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.run(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, title TEXT,
      time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, time_archived INTEGER,
      metadata TEXT, revert TEXT, time_created INTEGER);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER);
    CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
    CREATE TABLE session_inbox(id TEXT, session_id TEXT, type TEXT, payload TEXT, delivery TEXT, enqueued_seq INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY, seq INTEGER);
  `);
  db.run("INSERT INTO session_v2(id,directory,time_busy) VALUES (?,?,1)", [sessionID, directory]);
  db.run("INSERT INTO event_sequence VALUES (?, 10)", [sessionID]);
  let seq = 1;
  function append(type: string, data: unknown, id = `msg_${seq}`) {
    db.run("INSERT INTO session_message VALUES (?1,?2,?3,?4,?5,?3)", [
      id,
      sessionID,
      ++seq,
      type,
      JSON.stringify(data),
    ]);
  }
  function idle(outcome = "succeeded") {
    append("idle", { outcome });
    db.run("UPDATE session_v2 SET time_idle=?, idle_outcome=?", [seq, outcome]);
  }
  function enqueue(type: string, data: unknown) {
    db.run("INSERT INTO session_inbox VALUES ('msg_next',?,?,?,'queue',?)", [
      sessionID,
      type,
      JSON.stringify(data),
      ++seq,
    ]);
  }
  append("assistant", { agent: "collab" }, context.messageID);
  db.run("INSERT INTO session_part VALUES (?,0,'tool',?)", [context.messageID, JSON.stringify(call)]);
  expect(registerOffer(entry)).toBeTrue();
  return { db, sessionID, context, entry, call, append, idle, enqueue };
}

export const words = "Can we run a retro on this? Go ahead and ship it, yes.";

export function snooze(db: Database, sessionID: Session.ID) {
  const group = {
    id: "group",
    owner: sessionID,
    phase: "active",
    since: 5,
    why: "Wait",
    wake: { kind: "manual" },
    members: [{ id: sessionID, rev: "v1", binding: "same" }],
  };
  db.run("INSERT INTO kv VALUES (?,?)", [
    stored,
    JSON.stringify({ version: 1, returns: [], receipts: [], checkpoint: 0, wake: 0, groups: [group] }),
  ]);
}

export function host(entry: Entry) {
  const {
    file,
    directory,
    context: { sessionID },
  } = entry;
  const location = { directory };
  const store = new Map<string, unknown>();
  const saved: Ship[] = [];
  const notices: string[] = [];
  const storage = {
    get: (key: string) => Effect.sync(() => store.get(key)),
    set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
    remove: (key: string) => Effect.sync(() => void store.delete(key)),
  };
  const scope = Effect.runSync(Scope.make());
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const events: unknown[] = [];
  const ctx = stub<Run["ctx"]>({
    storage,
    location,
    event: { subscribe: () => Stream.fromIterable(events.splice(0)) },
    session: {
      get: () => Effect.succeed({ id: sessionID, time: {}, location }),
      synthetic: ({ text }: { text: string }) => Effect.sync(() => void notices.push(text)),
    },
  });
  const run = Object.assign(entry.owner, {
    file,
    scope,
    ctx,
    proofs: new Map(),
    typed: new Map(),
    saves: saves(ctx),
    ships: {
      ...ships(ctx, stub<Parameters<typeof ships>[1]>({ file, changed: Effect.void })),
      save: (ship: Ship) => Effect.sync(() => void saved.push(ship)),
      drive: () => Effect.void,
    },
    records: { update: () => Effect.void, restore: () => Effect.void, decided: () => Effect.void },
    api: {
      get: () => Effect.succeed(Object.assign({}, entry.form, { state: { status: "pending" } })),
      cancel: () => Effect.void,
    },
  });
  const emit = async (type: string, data: object) => {
    events.push({
      type,
      data: { sessionID, ...data },
      durable: { aggregateID: sessionID, seq: 11 },
      created: Date.now(),
    });
    await Effect.runPromise(watch(run).pipe(Effect.flatMap(Fiber.join), Effect.scoped));
  };
  return { run, saved, emit, notices };
}

export function open(h = fixture()) {
  const { entry, sessionID, idle, db, append } = h;
  idle();
  const { run, saved, emit } = host(entry);
  const items = entry.rows.map(({ item }) => item);
  entry.form = form(entry.context, items);
  entry.confirmed = true;
  entry.openedAt = Date.now() - 3_600_000;
  const post = { form: entry.form.id, digest: digest({ form: entry.form.id, root: sessionID, items }) };
  const event: SessionPrompt = {
    sessionID,
    messageID: SessionMessage.ID.create(),
    delivery: "steer",
    metadata: { post },
    prompt: { text: words },
  };
  const context = callContext(sessionID, "yes");
  const admit = async () => {
    await Effect.runPromise(prompt(run, event));
    const user = { ...event.prompt, metadata: event.metadata };
    db.run("UPDATE session_v2 SET time_busy=4");
    append("user", user, event.messageID);
    await emit("session.inbox.enqueued", {
      inboxID: event.messageID,
      item: { type: "user", delivery: event.delivery, payload: user },
    });
    append(
      "assistant",
      {
        agent: "collab",
        content: [
          { type: "tool", id: context.id, name: "publish", state: { status: "running", input: { yes: words } } },
        ],
      },
      context.messageID,
    );
  };
  return { ...h, run, context, post, event, saved, emit, admit };
}
