import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { DateTime, Deferred, Effect, Exit, PubSub, Schedule, Schema, Scope, Stream } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepare } from "../cleanup/archive.ts";
import { git } from "../cleanup/git.ts";
import { home } from "../guard/paths.ts";
import { retag, revise, tag, type Change } from "../sessions/tags.ts";
import { form, Input, summaryProblem } from "./offer.ts";
import plugin from "./server.ts";

const sessionID = "ses_owner";
const call = { sessionID, messageID: "msg_done", id: "call_done", agent: "collab" };
const followup = { ...call, messageID: "msg_followup", id: "call_followup" };
const input: Input = { recommend: "closed", flags: ["fix"], summary: "Landed." };
const run = Effect.runPromise;
type Note = {
  sessionID: string;
  description: string;
  text: string;
  resume: boolean;
  metadata: Record<string, unknown>;
};
type Event = {
  type: string;
  data: { sessionID: string; id?: string; answer?: Form.Answer };
  durable?: { aggregateID: string; seq: number; version: number };
};
type Idle = (event: { sessionID: string; background: unknown[] }) => Effect.Effect<void>;
type Registered = Pick<Tool.Info, "name" | "options"> & {
  execute: (value: Input, context: typeof call) => Effect.Effect<Tool.Result, unknown>;
};

function database(dir: string) {
  const file = path.join(dir, "test.db");
  const db = new Database(file, { create: true });
  db.run(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, path TEXT, metadata TEXT, time_busy INTEGER,
      time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, time_archived INTEGER, time_compacting INTEGER, revert TEXT,
      doorbell INTEGER DEFAULT 0);
    CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, type TEXT, data TEXT);
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER);
    CREATE TRIGGER advance AFTER INSERT ON session_message BEGIN
      INSERT INTO event_sequence VALUES (new.session_id, new.seq)
        ON CONFLICT(aggregate_id) DO UPDATE SET seq = max(seq, excluded.seq);
    END;
    CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, data TEXT, session_id TEXT, type TEXT);
    CREATE TABLE session_inbox (session_id TEXT, type TEXT, payload TEXT);
    CREATE TABLE job (session_id TEXT, status TEXT);
    INSERT INTO session_v2 (id, directory, time_busy, time_suspended) VALUES ('ses_owner', '/repo', 10, 10);
    INSERT INTO session_message VALUES ('msg_command', 'ses_owner', 0, 'user', '{"text":"/done"}');
    INSERT INTO session_message VALUES ('msg_done', 'ses_owner', 1, 'assistant', '{}');
  `);
  db.run("INSERT INTO session_part VALUES ('msg_done', 0, ?, 'ses_owner', 'tool')", [
    JSON.stringify({
      type: "tool",
      name: "done",
      id: call.id,
      state: { status: "completed", input, metadata: { handoff: "done" } },
    }),
  ]);
  return { file, db };
}

class Host {
  dir = mkdtempSync(path.join(tmpdir(), "done-"));
  store = database(this.dir);
  bus = Effect.runSync(PubSub.unbounded<Event>());
  scope = Effect.runSync(Scope.make());
  gate = Effect.runSync(Deferred.make<void>());
  tool!: Registered;
  idle!: Idle;
  after!: (event: object) => Effect.Effect<void>;
  kv = new Map<string, unknown>();
  actions: unknown[] = [];
  notes: Note[] = [];
  forms: Form.Info[] = [];
  cancelled: string[] = [];
  cache = new Map<string, Form.Detail>();
  reads = 0;
  busy = 10;
  title = "[ISSUES,REFUSALS] Work";
  directory = "/repo";
  child = false;
  waiting = false;
  failCreate = false;
  failTag = false;
  tagging = false;
  pauseTag = false;
  tagGate = Effect.runSync(Deferred.make<void>());
  binding?: string;
  flow?: { links: Record<string, number>; marks: Record<number, string> };
  plugins = [{ id: "done", state: { status: "active" as const } }];

  session = {
    get: ({ sessionID: id }: { sessionID: string }) =>
      Effect.sync(() => ({
        id,
        title: this.title,
        location: { directory: this.directory },
        parentID: this.child ? "ses_parent" : undefined,
        time: { busy: DateTime.makeUnsafe(this.busy) },
      })),
    hook: (key: string, idle: Idle) =>
      Effect.sync(() => {
        expect(key).toBe("experimental.idle");
        this.idle = idle;
      }),
    wait: () =>
      Effect.suspend(() => {
        this.waiting = true;
        return Deferred.await(this.gate);
      }),
    synthetic: (note: Note) =>
      Effect.sync(() => {
        this.store.db.run("INSERT INTO session_inbox (session_id) VALUES ('ses_owner')");
        this.notes.push(note);
      }),
    form: {
      create: (info: Form.Info) =>
        Effect.suspend(() => {
          this.forms.push(info);
          if (this.failCreate) return Effect.fail("form unavailable");
          this.storeForm(info, { status: "pending" });
          return Effect.succeed(info);
        }),
      get: ({ formID }: { formID: string }) =>
        Effect.suspend(() => {
          this.reads++;
          const detail = this.cache.get(formID);
          return detail ? Effect.succeed(detail) : Effect.fail("form expired");
        }),
      cancel: ({ formID }: { formID: string }) => Effect.sync(() => this.cancelled.push(formID)),
    },
  };

  tools = [
    {
      id: "opencode_session_tag",
      execute: (change: Change) =>
        Effect.gen({ self: this }, function* () {
          this.tagging = true;
          if (this.pauseTag) yield* Deferred.await(this.tagGate);
          if (this.failTag) throw new Error("tag failed");
          this.actions.push(change);
          this.title = retag(this.title, revise(tag(this.title), change));
        }),
    },
    { id: "artifact", execute: (change: object) => Effect.sync(() => this.actions.push(change)) },
  ];

  rpc = ({ id }: { id: string }) => ({
    bindings: () => Effect.sync(() => ({ [sessionID]: this.binding })),
    state: () => Effect.sync(() => ({ flow: this.flow })),
    close: (change: object) =>
      Effect.sync(() => {
        this.actions.push({ id, ...change });
        return [{ lane: "ses_finished" }];
      }),
  });

  async load() {
    const ctx = {
      app: { channel: "test" },
      location: { directory: this.directory },
      plugin: { list: () => Effect.sync(() => ({ data: this.plugins })) },
      session: this.session,
      rpc: this.rpc,
      storage: {
        get: (key: string) => Effect.sync(() => this.kv.get(key)),
        set: (key: string, value: unknown) => Effect.sync(() => this.kv.set(key, value)),
        remove: (key: string) => Effect.sync(() => this.kv.delete(key)),
        scan: ({ prefix }: { prefix: string }) =>
          Effect.sync(() => ({
            entries: [...this.kv].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
          })),
      },
      event: { subscribe: () => Stream.fromPubSub(this.bus) },
      tool: {
        hook: (name: string, hook: typeof this.after) =>
          Effect.sync(() => {
            if (name === "execute.after") this.after = hook;
          }),
        list: () => Effect.succeed(this.tools),
        transform: (edit: (editor: unknown) => void) =>
          Effect.sync(() =>
            edit({
              add: (tool: Registered) => {
                this.tool = tool;
              },
            }),
          ),
      },
    };
    const was = process.env.OPENCODE_DB;
    process.env.OPENCODE_DB = this.store.file;
    try {
      await run(plugin.effect(ctx as never).pipe(Effect.provideService(Scope.Scope, this.scope)));
      this.plugins = [...this.plugins];
    } finally {
      if (was === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = was;
    }
  }

  offer(value = input) {
    return run(this.tool.execute(value, call));
  }

  async open(value = input) {
    await this.offer(value);
    await run(this.idle({ sessionID, background: [] }));
    await until(() => this.forms.length > 0);
  }

  async finish() {
    this.store.db.run(
      "UPDATE session_v2 SET time_idle = time_busy + 10, idle_outcome = 'succeeded', time_suspended = NULL WHERE id = 'ses_owner'",
    );
    this.store.db.run(`INSERT INTO session_message VALUES (?, 'ses_owner', ?, 'idle', '{"outcome":"succeeded"}')`, [
      `msg_idle_${this.busy}`,
      this.busy === 10 ? 2 : 7,
    ]);
    await run(Deferred.succeed(this.gate, undefined));
  }

  send(type: string, id?: string, answer?: Form.Answer) {
    if (type.startsWith("form.")) return run(PubSub.publish(this.bus, { type, data: { sessionID, id, answer } }));
    const { seq } = this.store.db
      .query<{ seq: number }, [string]>("UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id=? RETURNING seq")
      .get(sessionID)!;
    const durable = { aggregateID: sessionID, seq, version: 1 };
    return run(PubSub.publish(this.bus, { type, data: { sessionID }, durable }));
  }

  storeForm({ sessionID: owner, id, title, metadata, fields }: Form.Info, state: Form.State) {
    this.cache.set(id, { sessionID: owner, id, title, metadata, fields, state });
  }

  async answer(answer?: Form.Answer) {
    const info = this.forms.at(-1)!;
    this.storeForm(info, answer ? { status: "answered", answer } : { status: "cancelled" });
    await this.send(answer ? "form.replied" : "form.cancelled", info.id, answer);
  }

  async resume(state = "cleanup", value = input) {
    this.store.db.run(
      "UPDATE session_part SET data = json_set(data, '$.state.input', json(?)) WHERE message_id = 'msg_done'",
      [JSON.stringify(value)],
    );
    await this.open(value);
    await this.finish();
    await this.answer({ q0: state });
    await until(() => this.notes.length === 1);
    this.busy = 30;
    this.waiting = false;
    this.gate = Effect.runSync(Deferred.make<void>());
    this.store.db.run(`
      DELETE FROM session_inbox;
      UPDATE session_v2 SET time_busy = 30, time_suspended = 30 WHERE id = 'ses_owner';
      INSERT INTO session_message VALUES ('msg_followup', 'ses_owner', 5, 'assistant', '{}');
    `);
    this.store.db.run("INSERT INTO session_message VALUES ('msg_note', 'ses_owner', 3, 'synthetic', ?)", [
      JSON.stringify(this.notes[0]),
    ]);
  }

  async next(value = input, turn = followup) {
    const part = (state: object) => JSON.stringify({ type: "tool", name: "done", id: turn.id, state });
    this.store.db.run("INSERT INTO session_part VALUES (?, 0, ?, 'ses_owner', 'tool')", [
      turn.messageID,
      part({ status: "running", input: value }),
    ]);
    const result = await run(this.tool.execute(value, turn));
    this.store.db.run("UPDATE session_part SET data = ? WHERE message_id = ?", [
      part({ status: "completed", input: value, metadata: result.metadata }),
      turn.messageID,
    ]);
    return result;
  }

  stop() {
    return run(Scope.close(this.scope, Exit.void));
  }
}

async function until(ready: () => boolean) {
  const result = await run(
    Effect.sync(ready).pipe(Effect.repeat({ until: Boolean, times: 100, schedule: Schedule.spaced("5 millis") })),
  );
  expect(result).toBe(true);
}

let host: Host;

beforeEach(async () => {
  host = new Host();
  await host.load();
});

afterEach(async () => {
  host.cache.clear();
  await host.stop();
  host.store.db.close();
  rmSync(host.dir, { recursive: true, force: true });
});

test("the native tool accepts only a bounded summary, known recommendation and distinct non-sticky flags", () => {
  expect(host.tool.name).toBe("done");
  expect(host.tool.options).toEqual({ codemode: false, permission: "question" });
  const accepts = Schema.is(Input);
  expect(accepts({ ...input, summary: "💡".repeat(1000) })).toBe(true);
  for (const summary of ["", "a\0b", "💡".repeat(1000) + "x"]) expect(accepts({ ...input, summary })).toBe(false);
  expect(accepts({ ...input, flags: ["refusals"] })).toBe(false);
  expect(accepts({ ...input, flags: ["fix", "fix"] })).toBe(false);
  expect(accepts({ ...input, recommend: "yes" })).toBe(false);
  expect(accepts({ ...input, recommend: "retro" })).toBe(false);
  for (const recommend of ["closed", "research", "cleanup", "recheck", "keep", "archived"])
    expect(accepts({ ...input, recommend })).toBe(true);
  expect(Schema.toJsonSchemaDocument(Input, { onExcessProperty: "error" }).schema.additionalProperties).toBe(false);
});

test("done enforces summary cap and prose-wall rules while preserving pre-reload Cleanup consent", async () => {
  const exact700 = `${Array.from({ length: 7 }, () => `- ${"a".repeat(97)}`).join("\n")}a`;
  expect(Array.from(exact700).length).toBe(700);
  expect(summaryProblem(`${exact700} https://example.com/${"x".repeat(200)}`)).toBeUndefined();
  expect(
    summaryProblem(
      `**Landed.**\n\n- Checked\n\n${"Cleanup: archive and remove .worktrees/a (2 files). Merged.\n".repeat(15)}\nScratch **0 B** left.`,
    ),
  ).toBeUndefined();
  expect(summaryProblem(`Cleanup: ${"a".repeat(261)}`)).toContain("270-character paragraph");
  expect(summaryProblem(`${"a".repeat(261)}\n- Checked`)).toContain("261-character paragraph");
  expect(summaryProblem("One.\n\nTwo.\n\nThree.")).toContain("3 prose paragraphs without a list");

  const over = { ...input, summary: `${exact700}a` };
  host.store.db.run(
    "UPDATE session_part SET data = json_set(data, '$.state.input', json(?)) WHERE message_id = 'msg_done'",
    [JSON.stringify(over)],
  );
  expect(await host.offer(over).catch(String)).toContain("701 non-preview characters");
  expect(host.forms).toEqual([]);

  const legacy: Input = { ...input, summary: "a".repeat(800) };
  await host.resume();
  const [info] = host.forms;
  host.storeForm(form(call, legacy, info.id), { status: "answered", answer: { q0: "cleanup" } });
  host.store.db.run(
    "UPDATE session_part SET data = json_set(data, '$.state.input', json(?)) WHERE message_id = 'msg_done'",
    [JSON.stringify(legacy)],
  );
  expect((await host.next()).content).toContain("without another offer");
});

test("the handoff is root-only, single-use and carries tool origin", async () => {
  host.child = true;
  expect(await host.offer().catch(String)).toContain("top-level");
  host.child = false;
  expect((await host.offer()).metadata).toEqual({ handoff: "done" });
  expect(await host.offer().catch(String)).toContain("already pending");
  expect(host.forms).toEqual([]);
  await run(host.idle({ sessionID, background: [] }));
  await run(host.idle({ sessionID, background: [] }));
  expect(host.forms).toHaveLength(1);
  expect(host.forms[0]).toMatchObject({
    sessionID,
    metadata: { kind: "done", tool: { messageID: call.messageID, id: call.id } },
  });
  const [field] = host.forms[0].fields;
  expect(field).toMatchObject({ key: "q0", default: "closed", custom: false });
  expect(host.notes).toEqual([]);
});

test("closing waits for terminal idle, preserves flags and settles only once", async () => {
  await host.open();
  await host.send("form.replied", "frm_foreign");
  await Bun.sleep(5);
  expect(host.waiting).toBe(false);
  await host.answer({ q0: "closed" });
  await until(() => host.waiting);
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
  await host.finish();
  await until(() => host.notes.length === 1);
  await host.answer({ q0: "recheck" });
  await Bun.sleep(5);
  expect(host.actions).toEqual([{ state: "closed", add: ["fix"] }]);
  expect(host.title).toBe("[CLOSED,FIX,ISSUES,REFUSALS] Work");
  expect(host.notes).toHaveLength(1);
  expect(host.notes[0]).toMatchObject({
    resume: false,
    metadata: { source: "done", state: "closed", formID: host.forms[0].id, callID: call.id },
  });
});

const silent: (Form.Answer | undefined)[] = [
  undefined,
  { q0: "keep" },
  { q0: "unknown" },
  { q0: ["closed"] },
  { q0: "closed", q1: true },
  { q0: "cleanup", extra: false },
];
for (const answer of silent) {
  test(`silent dismissal for ${JSON.stringify(answer)}`, async () => {
    await host.open();
    await host.finish();
    await host.answer(answer);
    await until(() => host.reads > 0);
    await host.stop();
    expect(host.actions).toEqual([]);
    if (answer?.q0 === "keep")
      expect([...host.kv.values()]).toContainEqual(expect.objectContaining({ state: "keep", wrong: true }));
    expect(host.notes).toEqual([]);
    expect(host.store.db.query("SELECT * FROM session_inbox").all()).toEqual([]);
  });
}

for (const [state, text] of Object.entries({
  cleanup:
    "remove only the approved worktrees/branches and scratch covered by the Finished summary under the done skill, then call done with recommend closed before this turn ends; it closes without another offer.",
  recheck: "Double-check the original ask. Scout for unfinished work, then offer Done again if ready.",
})) {
  test(`${state}: one resume, no action on a duplicate reply or idle without another done call`, async () => {
    await host.resume(state);
    await host.send("form.replied", host.forms[0].id, { q0: "closed" });
    await run(host.idle({ sessionID, background: [] }));
    await host.finish();
    await host.stop();
    expect(host.forms).toHaveLength(1);
    expect(host.actions).toEqual([]);
    expect(host.notes).toEqual([
      {
        sessionID,
        text,
        description: text,
        resume: true,
        metadata: { source: "done", state, formID: host.forms[0].id, callID: call.id },
      },
    ]);
  });
}

test("Cleanup followed by explicit closed survives reload and instruction notices, and closes exactly once at successful idle", async () => {
  await host.resume();
  await host.stop();
  host.scope = await run(Scope.make());
  await host.load();
  host.store.db.run(`INSERT INTO session_message VALUES ('msg_instructions', 'ses_owner', 4, 'synthetic',
    '{"metadata":{"instruction":{"paths":["AGENTS.md"]}}}')`);
  const result = await host.next({ ...input, flags: ["reviewme"] });
  expect(result.content).toContain("without another offer");
  expect(result.metadata).toEqual({ handoff: "done" });
  await run(host.idle({ sessionID, background: [] }));
  await until(() => host.waiting);
  await run(host.idle({ sessionID, background: [] }));
  expect(host.actions).toEqual([]);
  expect(host.notes).toHaveLength(1);
  await host.finish();
  await until(() => host.notes.length === 2);
  expect(host.forms).toHaveLength(1);
  expect(host.actions).toEqual([{ state: "closed", add: ["fix", "reviewme"] }]);
  expect(host.notes[1]).toMatchObject({
    resume: false,
    metadata: { source: "done", state: "closed", formID: host.forms[0].id, callID: followup.id },
  });
});

test("mail held behind the card doesn't void the Cleanup tap", async () => {
  await host.resume();
  host.store.db.run(`
    UPDATE session_message SET seq = 4 WHERE id = 'msg_note';
    INSERT INTO session_message VALUES ('msg_mail', 'ses_owner', 3, 'synthetic', '{"metadata":{"source":"mail"}}');
  `);
  expect((await host.next()).content).toContain("without another offer");
});

test("automatic close keeps original issues, deduplicates flags and leaves the follow-up input intact", async () => {
  host.title = "[REFUSALS] Work";
  await host.resume("cleanup", { ...input, flags: ["fix", "issues"] });
  const next: Input = { ...input, flags: ["reviewme", "fix"] };
  await host.next(next);
  await run(host.idle({ sessionID, background: [] }));
  await host.finish();
  await until(() => host.notes.length === 2);
  expect(host.actions[0]).toEqual({ state: "closed", add: ["fix", "issues", "reviewme"] });
  expect(host.title).toBe("[CLOSED,FIX,ISSUES,REVIEWME,REFUSALS] Work");
  expect(next.flags).toEqual(["reviewme", "fix"]);
  expect(
    host.store.db
      .query(
        "SELECT json_extract(data, '$.state.input.flags') AS flags FROM session_part WHERE message_id = 'msg_followup'",
      )
      .get(),
  ).toEqual({ flags: '["reviewme","fix"]' });
});

async function expectCheck() {
  host.store.db.run(`
    UPDATE session_message SET id='msg_check' WHERE id='msg_followup';
    INSERT INTO session_message VALUES ('msg_followup', 'ses_owner', 6, 'assistant', '{}');
  `);
  const result = await host.next(input, { ...call, messageID: "msg_check", id: "call_check" });
  expect(result.content).toContain("call `done` again");
  expect(result.metadata).toBeUndefined();
}

async function expectNewOffer(value = input) {
  expect((await host.next(value)).content).toContain("Queued a Finished form");
  await run(host.idle({ sessionID, background: [] }));
  await until(() => host.forms.length === 2);
  expect(host.forms[1].id).not.toBe(host.forms[0].id);
  expect(host.forms[1].metadata).toEqual({ kind: "done", tool: { id: followup.id, messageID: followup.messageID } });
  expect(host.notes).toHaveLength(1);
  expect(host.actions).toEqual([]);
}

test("recheck never authorizes automatic close", async () => {
  await host.resume("recheck");
  await expectNewOffer();
});

for (const recommend of ["research", "archived", "cleanup", "keep", "recheck"] as const) {
  test(`Cleanup cannot skip a ${recommend} offer`, async () => {
    await host.resume();
    await expectNewOffer({ ...input, recommend });
  });
}

for (const [reason, sql] of Object.entries({
  user: "INSERT INTO session_message VALUES ('msg_user', 'ses_owner', 4, 'user', '{}')",
  idle: "INSERT INTO session_message VALUES ('msg_idle', 'ses_owner', 4, 'idle', '{}')",
  move: "INSERT INTO session_message VALUES ('msg_move', 'ses_owner', 4, 'location-switched', '{}')",
  compaction: "INSERT INTO session_message VALUES ('msg_compact', 'ses_owner', 4, 'compaction', '{}')",
  mail: `INSERT INTO session_message VALUES ('msg_mail', 'ses_owner', 4, 'synthetic', '{"metadata":{"source":"mail"}}')`,
  "other done note": `INSERT INTO session_message VALUES ('msg_retro', 'ses_owner', 4, 'synthetic', '{"metadata":{"source":"done","state":"retro"}}')`,
  "replayed note": `INSERT INTO session_message SELECT 'msg_copy', session_id, 4, type, data FROM session_message WHERE id = 'msg_note'`,
  "wrong call":
    "UPDATE session_message SET data = json_set(data, '$.metadata.callID', 'another') WHERE id = 'msg_note'",
  "malformed note": `UPDATE session_message SET data = '{"metadata":"invalid"}' WHERE id = 'msg_note'`,
  "missing handoff": "UPDATE session_part SET data = json_remove(data, '$.state.metadata.handoff')",
  "incomplete call": "UPDATE session_part SET data = json_set(data, '$.state.status', 'running')",
  "wrong input": "UPDATE session_part SET data = json_set(data, '$.state.input.summary', 'Other offer')",
  "another session": "UPDATE session_message SET session_id = 'ses_other' WHERE id = 'msg_done'",
  "failed turn": `UPDATE session_message SET data = '{"outcome":"failed"}' WHERE type = 'idle'`,
})) {
  test(`Cleanup requires another offer after ${reason}`, async () => {
    await host.resume();
    host.store.db.run(sql);
    if (!["idle", "move", "compaction", "mail"].includes(reason)) await expectCheck();
    await expectNewOffer();
  });
}

for (const [reason, change] of Object.entries({
  "expired form": undefined,
  "wrong owner": { sessionID: "ses_other" },
  "wrong form": { id: "frm_other" },
  "different tool": { metadata: { kind: "question", tool: { messageID: call.messageID, id: call.id } } },
  "other message": { metadata: { kind: "done", tool: { messageID: followup.messageID, id: call.id } } },
  pending: { state: { status: "pending" } },
  cancelled: { state: { status: "cancelled" } },
  "different answer": { state: { status: "answered", answer: { q0: "recheck" } } },
  "malformed answer": { state: { status: "answered", answer: { q0: "cleanup", q1: true } } },
})) {
  test(`Cleanup requires another offer for ${reason}`, async () => {
    await host.resume();
    const { id } = host.forms[0];
    if (change) Object.assign(host.cache.get(id)!, change);
    else host.cache.delete(id);
    await expectCheck();
    await expectNewOffer();
  });
}

for (const reason of ["evicted form", "changed original flags"]) {
  test(`Cleanup falls back to a separate offer without inheriting flags: ${reason}`, async () => {
    host.title = "Work";
    await host.resume("cleanup", { ...input, flags: ["fix", "issues"] });
    expect((await host.next({ ...input, flags: ["reviewme"] })).content).toContain("without another offer");
    await run(host.idle({ sessionID, background: [] }));
    await until(() => host.waiting);
    if (reason === "evicted form") host.cache.clear();
    else
      host.store.db.run(
        `UPDATE session_part SET data = json_set(data, '$.state.input.flags', json('["todo"]')) WHERE message_id = 'msg_done'`,
      );
    await host.finish();
    await until(() => host.forms.length === 2);
    expect(host.actions).toEqual([]);
    await host.answer({ q0: "research" });
    await until(() => host.notes.length === 2);
    expect(host.actions[0]).toEqual({ state: "research", add: ["reviewme"] });
    expect(host.title).toBe("[RESEARCH,REVIEWME] Work");
    expect(host.notes[1].metadata).toMatchObject({ state: "research", formID: host.forms[1].id });
  });
}

for (const [reason, sql] of Object.entries({
  compaction: "INSERT INTO session_message VALUES ('msg_compact', 'ses_owner', 6, 'compaction', '{}')",
  user: "INSERT INTO session_message VALUES ('msg_new', 'ses_owner', 6, 'user', '{}')",
  inbox: "INSERT INTO session_inbox (session_id) VALUES ('ses_owner')",
  "incomplete follow-up": "DELETE FROM session_part WHERE message_id = 'msg_followup'",
  "changed recommendation":
    "UPDATE session_part SET data = json_set(data, '$.state.input.recommend', 'keep') WHERE message_id = 'msg_followup'",
  "new execution": "UPDATE session_v2 SET time_busy = 60",
})) {
  test(`a queued Cleanup close is withdrawn for ${reason}`, async () => {
    await host.resume();
    await host.next();
    await run(host.idle({ sessionID, background: [] }));
    await until(() => host.waiting);
    host.store.db.run(sql);
    await host.finish();
    await host.stop();
    expect(host.forms).toHaveLength(1);
    expect(host.actions).toEqual([]);
    expect(host.notes).toHaveLength(1);
  });
}

test("a recovery turn after compaction and idle cannot reuse Cleanup", async () => {
  await host.resume();
  await host.next();
  host.store.db.run(`
    UPDATE session_message SET seq = 2800 WHERE id = 'msg_followup';
    INSERT INTO session_message VALUES ('msg_reply', 'ses_owner', 2810, 'assistant', '{}'),
      ('msg_compact', 'ses_owner', 2818, 'compaction', '{}');
  `);
  await run(host.idle({ sessionID, background: [] }));
  host.store.db.run(`
    INSERT INTO session_message VALUES ('msg_idle', 'ses_owner', 2820, 'idle', '{"outcome":"succeeded"}'),
      ('msg_recovery', 'ses_owner', 2823, 'synthetic', '{}'),
      ('msg_retry', 'ses_owner', 2824, 'assistant', '{}');
  `);
  expect(host.forms).toHaveLength(1);
  expect(host.actions).toEqual([]);
  expect(host.notes).toHaveLength(1);
  const retry = await host.next(input, { ...call, messageID: "msg_retry", id: "call_retry" });
  expect(retry.content).toContain("call `done` again");
  expect(retry.metadata).toBeUndefined();
});

test("automatic close still refuses new work after the idle hook", async () => {
  await host.resume();
  await host.next();
  await run(host.idle({ sessionID, background: [] }));
  await until(() => host.waiting);
  host.store.db.run("INSERT INTO job VALUES ('ses_owner','running')");
  await host.finish();
  await until(() => host.notes.length === 2);
  expect(host.actions).toEqual([]);
  expect(host.notes[1].text).toContain("Not closed");
});

for (const event of ["session.execution.started", "session.inbox.enqueued", "session.execution.interrupted"]) {
  test(`${event} withdraws the form silently, even if a late answer arrives`, async () => {
    await host.open();
    await host.finish();
    await host.send(event);
    await until(() => host.cancelled.length === 1);
    await host.answer({ q0: "cleanup" });
    await host.stop();
    expect(host.actions).toEqual([]);
    expect(host.notes).toEqual([]);
    expect(host.store.db.query("SELECT * FROM session_inbox").all()).toEqual([]);
  });
}

test("a superseded call cannot open a form", async () => {
  await host.offer();
  host.store.db.run("DELETE FROM session_part");
  await run(host.idle({ sessionID, background: [] }));
  expect(host.forms).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("preselects the recommendation without acting on it", async () => {
  host.store.db.run("UPDATE session_part SET data = json_set(data, '$.state.input.recommend', 'keep')");
  await run(host.tool.execute({ ...input, recommend: "keep" }, call));
  await run(host.idle({ sessionID, background: [] }));
  const [field] = host.forms[0].fields;
  expect(field).toMatchObject({ default: "keep" });
  if (field.type !== "string") throw new Error("not a single choice");
  expect(field.options?.find((option) => option.value === "keep")?.label).toBe("Continue working (Recommended)");
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("wrong agent or already closed cannot queue", async () => {
  expect(await run(host.tool.execute(input, { ...call, agent: "build/general" })).catch(String)).toContain("Collab");
  host.title = "[RESEARCH] Finished";
  expect(await host.offer().catch(String)).toContain("open, unparked");
  expect(host.forms).toEqual([]);
});

test("only closing recommendations require every owned copy to be released, handed off or explicitly kept", async () => {
  const dir = prepare(host.store.file);
  const db = new Database(`${dir}/owners.db`, { create: true });
  db.run("CREATE TABLE copy(id TEXT PRIMARY KEY,data TEXT)");
  const repo = `${host.dir}/repo`;
  const checkout = `${repo}/.worktrees/fix`;
  mkdirSync(checkout, { recursive: true });
  await git(repo, "init", "--template=", "-q");
  const empty = await git(repo, "mktree");
  const tip = await git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit-tree",
    empty,
    "-m",
    "base",
  );
  await git(repo, "update-ref", "refs/heads/branch-only", tip);
  await git(repo, "pack-refs", "--all");
  const put = (id: string, changes = {}) =>
    db.run("INSERT OR REPLACE INTO copy VALUES (?,?)", [
      id,
      JSON.stringify({
        id,
        owner: sessionID,
        target: { repo, branch: "fix", checkout },
        keep: [],
        transfers: [],
        ...changes,
      }),
    ]);
  put("first", { keep: ["branch"] });
  put("second", { target: { repo, branch: "branch-only" }, release: { line: "Cleanup: draft" } });
  put("missing-repo", { target: { repo: `${host.dir}/gone`, branch: "gone" } });
  put("both-gone", { target: { repo, branch: "gone", checkout: `${repo}/.worktrees/gone` } });
  put("someone", { owner: "other" });
  put("archived", { receipt: "archived" });
  put("retired", { retired: 1 });
  put("deferred", { release: { to: "maintainer" } });
  put("offered", { transfers: [{ to: "recipient" }] });
  put("kept", { keep: ["checkout"] });
  put("kept-branch", { target: { repo, branch: "kept" }, keep: ["branch"] });
  db.close();
  for (const recommend of ["closed", "research", "archived", "cleanup"] as const) {
    host.store.db.run("UPDATE session_part SET data = json_set(data, '$.state.input.recommend', ?)", [recommend]);
    const result = await host.offer({ ...input, recommend }).catch(String);
    if (recommend === "cleanup") expect(result).toMatchObject({ metadata: { handoff: "done" } });
    else {
      for (const part of ["first", checkout, "second", "branch-only", 'action: "release"', "Cleanup:"])
        expect(result).toContain(part);
      for (const id of ["someone", "archived", "retired", "offered", "kept-branch", "missing-repo", "both-gone"])
        expect(result).not.toContain(id);
    }
  }
});

test("only inspections from the real dotfiles scripts leave no persistent visit", async () => {
  const checkout = `${host.dir}/.worktrees/check`;
  const config = `${home}/dotfiles/config/opencode`;
  const scripts = `${config}/skills/git/worktrees`;
  mkdirSync(checkout, { recursive: true });
  const shell = (command: string) =>
    run(host.after({ sessionID, tool: "shell", status: "completed", input: { command, workdir: checkout } }));
  for (const command of [
    `${scripts}/landed.sh .`,
    `bash ${scripts}/check-landed.sh .`,
    `bun ${config}/plugins/cleanup/cli.ts daily`,
    `bun ${config}/plugins/cleanup/cli.ts review /repo`,
    `bun ${config}/plugins/cleanup/cli.ts inspect /repo topic .`,
    "git merge-tree --write-tree master topic",
  ]) {
    await shell(command);
    expect([...host.kv.values()], command).not.toContainEqual(expect.objectContaining({ dir: checkout }));
  }
  for (const command of [
    "./landed.sh .",
    "bash /repo/skills/git/worktrees/check-landed.sh .",
    "bun plugins/cleanup/cli.ts daily",
    "bun /repo/config/opencode/plugins/cleanup/cli.ts review /repo",
    `${scripts}/landed.sh . && touch file`,
  ]) {
    host.kv.clear();
    await shell(command);
    expect([...host.kv.values()], command).toContainEqual(expect.objectContaining({ dir: checkout }));
  }
});

for (const sql of [
  "INSERT INTO job VALUES ('ses_owner','running')",
  "INSERT INTO session_inbox (session_id) VALUES ('ses_owner')",
  "INSERT INTO session_v2 (id, parent_id, time_suspended) VALUES ('ses_lane','ses_owner',10)",
]) {
  test(`refuses to queue for active work: ${sql}`, async () => {
    host.store.db.run(sql);
    expect(await host.offer().catch(String)).toContain("Done must wait");
    expect(host.forms).toEqual([]);
    expect(host.notes).toEqual([]);
  });
}

test("a job racing the idle hook explains the stop after wait without waking", async () => {
  await host.offer();
  await run(host.idle({ sessionID, background: [{ kind: "shell" }] }));
  expect(host.forms).toEqual([]);
  expect(host.notes).toEqual([]);
  await host.finish();
  await until(() => host.notes.length === 1);
  expect(host.notes[0].resume).toBe(false);
  expect(host.notes[0].text).toContain("pending");
  expect(host.actions).toEqual([]);
});

test("scope disposal waits for the confirmed tag and the receipt", async () => {
  host.pauseTag = true;
  await host.open();
  await host.finish();
  await host.answer({ q0: "research" });
  await until(() => host.tagging);
  const stopped = host.stop();
  await Bun.sleep(10);
  await run(Deferred.succeed(host.tagGate, undefined));
  await stopped;
  expect(host.actions).toEqual([{ state: "research", add: ["fix"] }]);
  expect(host.notes[0]).toMatchObject({ resume: false, metadata: { state: "research" } });
});

test("a reply published before the cache update only settles the matching answer", async () => {
  await host.open();
  await host.finish();
  await host.send("form.replied", host.forms[0].id, { q0: "research" });
  await until(() => host.waiting);
  const [info] = host.forms;
  host.storeForm(info, { status: "answered", answer: { q0: "closed" } });
  await until(() => host.reads > 1);
  await host.stop();
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("a steered turn inside the same execution invalidates consent even without an event", async () => {
  await host.open();
  host.store.db.run("INSERT INTO session_message VALUES ('msg_new', 'ses_owner', 3, 'user', '{}')");
  await host.answer({ q0: "closed" });
  await host.finish();
  await until(() => host.waiting);
  await Bun.sleep(10);
  expect(host.notes).toEqual([]);
  expect(host.actions).toEqual([]);
});

test("reload keeps the open offer and settles its answer once", async () => {
  await host.open();
  const [info] = host.forms;
  await host.stop();
  expect(host.cancelled).toEqual([]);
  host.scope = await run(Scope.make());
  await host.load();
  await host.finish();
  await host.answer({ q0: "closed" });
  await until(() => host.notes.length === 1);
  await host.stop();
  expect(host.forms).toEqual([info]);
  expect(host.cancelled).toEqual([]);
  expect(host.actions).toEqual([{ state: "closed", add: ["fix"] }]);
  expect(host.notes).toHaveLength(1);
  expect(host.notes[0].metadata).toMatchObject({ state: "closed", formID: info.id });
});

test("a failed create frees the slot without resuming or acting on the old reply", async () => {
  host.failCreate = true;
  await host.open();
  await host.finish();
  await until(() => host.notes.length === 1);
  expect(host.notes[0].text).toContain("could not open");
  expect(host.notes[0].resume).toBe(false);
  host.notes.length = 0;
  host.store.db.run("DELETE FROM session_message WHERE type = 'idle'; DELETE FROM session_inbox;");
  host.failCreate = false;
  await host.open();
  await until(() => host.forms.length === 2);
  await host.send("form.replied", host.forms[0].id);
  await host.finish();
  await host.answer({ q0: "keep" });
  await until(() => host.reads > 0);
  expect(host.notes).toEqual([]);
  expect(host.actions).toEqual([]);
});

test("a failed tag stops the close and leaves a non-resuming failure note", async () => {
  host.failTag = true;
  host.binding = "shared";
  await host.open();
  await host.finish();
  await host.answer({ q0: "closed" });
  await until(() => host.notes.length === 1);
  expect(host.notes[0].resume).toBe(false);
  expect(host.notes[0].text).toContain("failed");
  expect(host.actions).toEqual([]);
});

test("rechecks active descendants and leaves the whole session open", async () => {
  await host.open();
  await host.finish();
  host.store.db.run(`
    INSERT INTO session_v2 (id, parent_id) VALUES ('ses_child','ses_owner'), ('ses_nested','ses_child');
    INSERT INTO job VALUES ('ses_nested', 'running');
  `);
  await host.answer({ q0: "closed" });
  await until(() => host.notes.length === 1);
  expect(host.actions).toEqual([]);
  expect(host.notes[0].text).toContain("Not closed");
});

test("closes only finished lanes, detaches only this binding and hands off uncertain directories", async () => {
  host.directory = host.dir;
  const checkout = `${host.dir}/.worktrees/fix`;
  mkdirSync(checkout, { recursive: true });
  writeFileSync(`${checkout}/.git`, "fixture");
  host.store.db.run(`
    INSERT INTO session_v2 (id, parent_id, metadata, idle_outcome, directory) VALUES
      ('ses_finished', 'ses_owner', '{"lane":"build"}', 'succeeded', '/repo/.worktrees/task/src'),
      ('ses_wait', 'ses_owner', '{"lane":"check"}', 'succeeded', '/tmp/opencode/shared/logs'),
      ('ses_failed', 'ses_owner', '{"lane":"retry"}', 'failed', '/repo'),
      ('ses_closed', 'ses_owner', '{"closed":{}}', 'succeeded', '/repo');
  `);
  host.flow = { links: { ses_wait: 1 }, marks: {} };
  host.binding = "shared";
  await run(
    host.after({
      sessionID,
      tool: "patch",
      status: "completed",
      result: { metadata: { files: [{ file: ".worktrees/fix/main.ts", patch: "/tmp/opencode/unrelated" }] } },
    }),
  );
  const { content } = await host.offer();
  expect(content).not.toContain("/repo/.worktrees/task");
  expect(content).toContain(checkout);
  expect(content).toContain("Mention only any limit the card left out; otherwise end chat in one line.");
  expect(content).not.toContain("unrelated");
  await run(host.idle({ sessionID, background: [] }));
  await host.finish();
  await host.answer({ q0: "closed" });
  await until(() => host.notes.length === 1);
  expect(host.actions.slice(1)).toEqual([{ id: "lanes", sessionID, lanes: ["ses_finished"] }, { detach: true }]);
});

test("a replacement binding stays attached", async () => {
  host.binding = "old";
  await host.open();
  await host.finish();
  host.binding = "new";
  await host.answer({ q0: "archived" });
  await until(() => host.notes.length === 1);
  expect(host.actions).toHaveLength(1);
  expect(host.notes[0].text).toContain("binding changed");
});
