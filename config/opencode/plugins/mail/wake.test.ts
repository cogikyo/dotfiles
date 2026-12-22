import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { propose } from "../sessions/roles.ts";
import { Consumer, type Host, register } from "./consumer.ts";
import { Receipts } from "./receipts.ts";

const pm = "ses_pm";
const sender = "ses_sender";
const schema = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, directory TEXT,
    workspace_id TEXT, metadata TEXT, revert TEXT, idle_outcome TEXT, time_created INTEGER, time_archived INTEGER,
    time_compacting INTEGER, time_suspended INTEGER, time_busy INTEGER, time_idle INTEGER);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  CREATE TABLE session_part (session_id TEXT, message_id TEXT, type TEXT, data TEXT);
  CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, payload TEXT, delivery TEXT,
    wake_on_restart INTEGER, time_created INTEGER);
  CREATE TABLE event_sequence (aggregate_id TEXT, seq INTEGER);`;

test("waiting info wakes an idle PM once for the whole pile", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mail-wake-"));
  const file = path.join(directory, "host.db");
  const db = new Database(file);
  db.run(schema);
  for (const [id, metadata] of [
    [pm, { sessionRole: propose(pm, "coordinator", "Miller") }],
    [sender, {}],
  ] as const)
    db.run(
      `INSERT INTO session_v2 (id, title, directory, metadata, idle_outcome, time_created, time_busy, time_idle)
       VALUES (?, ?, ?, ?, 'succeeded', 1, 1, 2)`,
      [id, id, directory, JSON.stringify(metadata)],
    );
  let seq = 0;
  const publish = (id: string, item: object) =>
    db.run("INSERT INTO session_message VALUES (?, ?, 'synthetic', ?, ?, ?)", [
      id,
      pm,
      ++seq,
      Date.now(),
      JSON.stringify(item),
    ]);

  const box = new Receipts(file, ":memory:");
  const wakes: Parameters<Host["synthetic"]>[0][] = [];
  const consumer = new Consumer(box, {
    cold: () => false,
    clearOfCards: async () => true,
    guard: () => "clear",
    authorize: () => false,
    reserve: () => () => {},
    outcome: () => "in-flight",
    synthetic: async (wake) => {
      wakes.push(wake);
      publish(wake.id, { text: wake.text, description: wake.description, metadata: wake.metadata });
    },
  });
  const unregister = register(box, { directory }, { forms: async () => [], permissions: async () => [] });
  try {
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
    const step = { sessionID: pm, messages: [] };
    await consumer.step(step, { directory });
    expect(step.messages).toHaveLength(3);
    step.messages.forEach((item, index) => publish(`msg_step${index}`, item));
    db.run("UPDATE session_v2 SET time_idle = 4 WHERE id = ?", [pm]);
    await consumer.sweep();
    expect(wakes).toHaveLength(1);
  } finally {
    unregister();
    box.db.close();
    db.close();
    rmSync(directory, { recursive: true });
  }
});
