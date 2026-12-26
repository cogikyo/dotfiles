import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { propose } from "../sessions/roles.ts";
import { Consumer, type Host, register } from "./consumer.ts";
import { connect, decisions } from "./host.ts";
import { Receipts } from "./receipts.ts";

const pm = "ses_pm";
const sender = "ses_sender";
const schema = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, directory TEXT,
    workspace_id TEXT, metadata TEXT, revert TEXT, model TEXT, idle_outcome TEXT, time_created INTEGER, time_archived INTEGER,
    time_compacting INTEGER, time_suspended INTEGER, time_busy INTEGER, time_idle INTEGER,
    doorbell INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  CREATE TABLE session_part (session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
  CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, payload TEXT, delivery TEXT,
    wake_on_restart INTEGER, time_created INTEGER);
  CREATE TABLE event_sequence (aggregate_id TEXT, seq INTEGER);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);`;

function fixture(target: string, metadata: object, guard?: (file: string) => Host["guard"]) {
  const directory = mkdtempSync(path.join(tmpdir(), "mail-wake-"));
  const file = path.join(directory, "host.db");
  const db = new Database(file);
  db.run(schema);
  for (const [id, saved] of [
    [target, metadata],
    [sender, {}],
  ] as const)
    db.run(
      `INSERT INTO session_v2 (id, title, directory, metadata, idle_outcome, time_created, time_busy, time_idle)
       VALUES (?, ?, ?, ?, 'succeeded', 1, 1, 2)`,
      [id, id, directory, JSON.stringify(saved)],
    );
  let seq = 0;
  const publish = (id: string, item: object) =>
    db.run("INSERT INTO session_message VALUES (?, ?, 'synthetic', ?, ?, ?)", [
      id,
      target,
      ++seq,
      Date.now(),
      JSON.stringify(item),
    ]);

  const box = new Receipts(file, ":memory:");
  const wakes: Parameters<Host["synthetic"]>[0][] = [];
  const consumer = new Consumer(box, {
    cold: () => false,
    clearOfCards: () => true,
    guard: guard?.(file) ?? (() => "clear"),
    authorize: () => false,
    reserve: () => () => {},
    outcome: () => "in-flight",
    synthetic: async (wake) => {
      wakes.push(wake);
      publish(wake.id, { text: wake.text, description: wake.description, metadata: wake.metadata });
    },
  });
  const unregister = register(box, { directory }, { forms: async () => [], permissions: async () => [] });
  return {
    directory,
    db,
    publish,
    box,
    wakes,
    consumer,
    unregister,
    [Symbol.dispose]: () => {
      unregister();
      box.db.close();
      db.close();
      rmSync(directory, { recursive: true });
    },
  };
}

test("waiting info wakes an idle PM once for the whole pile", async () => {
  using world = fixture(pm, { sessionRole: propose(pm, "coordinator", "Miller") });
  const { directory, db, publish, box, wakes, consumer } = world;
  for (const id of ["1", "2", "3", "4"])
    box.send(
      { sessionID: sender, messageID: `msg_${id}`, id },
      { to: pm, kind: "info", subject: `Report ${id}`, body: "Finished." },
    );
  await consumer.sweep();
  expect(wakes).toHaveLength(0);

  box.db.run("UPDATE receipt SET mail = json_set(mail, '$.sent', ?)", [Date.now() - 11 * 60_000]);
  await consumer.sweep();
  expect(wakes.map(({ metadata }) => "subject" in metadata && metadata.subject)).toEqual(["Report 1"]);

  db.run("UPDATE session_v2 SET time_busy = 3 WHERE id = ?", [pm]);
  const step = { sessionID: pm, first: true, messages: [] };
  await consumer.step(step, { directory });
  expect(step.messages).toHaveLength(3);
  step.messages.forEach((item, index) => publish(`msg_step${index}`, item));
  db.run("UPDATE session_v2 SET time_idle = 4 WHERE id = ?", [pm]);
  await consumer.sweep();
  expect(wakes).toHaveLength(1);
});

test("waiting mail wakes an Owner whose resume:false park was cleared without word from Cullyn", async () => {
  const owner = "ses_apps";
  const before = process.env.OPENCODE_DB;
  using world = fixture(
    owner,
    { sessionRole: propose(owner, "owner", "Apps"), parkHold: { by: owner, seq: 0 } },
    (file) => {
      process.env.OPENCODE_DB = file;
      return decisions({ app: { channel: "dev" } } as never).guard;
    },
  );
  try {
    world.box.send(
      { sessionID: sender, messageID: "msg_1", id: "1" },
      { to: owner, kind: "ask", subject: "Which slot?", body: "Which release slot should I take?" },
    );
    await world.consumer.sweep();
    expect(world.wakes.map(({ sessionID }) => sessionID)).toEqual([owner]);
  } finally {
    if (before === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = before;
  }
});

test("a job notice left by a restart holds mail only while its own turn is due", async () => {
  using world = fixture(pm, {});
  world.db.run("UPDATE session_v2 SET doorbell = 1 WHERE id = ?", [pm]);
  world.db.run("INSERT INTO session_inbox VALUES ('msg_job', ?, 'synthetic', ?, 'steer', 0, 1)", [
    pm,
    JSON.stringify({ text: "Cancelled", metadata: { source: "shell", jobID: "sh_1", state: "cancelled" } }),
  ]);
  world.box.send(
    { sessionID: sender, messageID: "msg_1", id: "1" },
    { to: pm, kind: "ask", subject: "Which slot?", body: "Which release slot should I take?" },
  );
  await world.consumer.sweep();
  expect(world.wakes).toHaveLength(0);

  world.db.run("UPDATE session_v2 SET doorbell = 0 WHERE id = ?", [pm]);
  await world.consumer.sweep();
  expect(world.wakes.map(({ sessionID, delivery }) => [sessionID, delivery])).toEqual([[pm, "steer"]]);
});

test("an ordinary letter wakes an idle, unparked session when the model says it's needed now", async () => {
  using world = fixture(pm, {});
  const { directory, box } = world;
  world.unregister();
  const woke = Promise.withResolvers<string>();
  const context = {
    location: { directory },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        yield* [];
      },
    },
    experimental: { generate: { text: async () => ({ text: '{"note":"","asks":"yes","news":"no"}' }) } },
    permission: { list: async () => [] },
    session: {
      form: { list: async () => [] },
      synthetic: async ({ sessionID }: { sessionID: string }) => woke.resolve(sessionID),
    },
  };
  const runtime = connect(context as never, box, {
    emit: async () => {},
    fail: (_, error) => woke.reject(error),
    guards: {
      guard: () => "clear",
      reserve: () => () => {},
      authorize: () => false,
      cold: () => false,
      clearOfCards: () => true,
      released: () => () => {},
    },
  });
  try {
    box.send(
      { sessionID: sender, messageID: "msg_1", id: "1" },
      { to: pm, kind: "info", subject: "Builds can run again", body: "The hold you were waiting on is over." },
    );
    box.received?.(pm);
    expect(await woke.promise).toBe(pm);
  } finally {
    await runtime.close();
  }
});
