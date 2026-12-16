import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { DateTime, Deferred, Effect, Exit, PubSub, Schedule, Schema, Scope, Stream } from "effect";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { retag, revise, tag, type Change } from "../sessions/tags.ts";
import { Input } from "./offer.ts";
import plugin from "./server.ts";

const sessionID = "ses_owner";
const call = { sessionID, messageID: "msg_done", id: "call_done", agent: "collab" };
const input: Input = { recommend: "closed", flags: ["fix"], summary: "Landed." };
const run = Effect.runPromise;
type Note = { text: string; resume: boolean; metadata: Record<string, unknown> };
type Event = { type: string; data: { sessionID: string; id?: string; answer?: Form.Answer } };
type Idle = (event: { sessionID: string; background: unknown[] }) => Effect.Effect<void>;
type Registered = Pick<Tool.Info, "name" | "options"> & {
  execute: (value: Input, context: typeof call) => Effect.Effect<Tool.Result, unknown>;
};

function database(dir: string) {
  const file = path.join(dir, "test.db");
  const db = new Database(file, { create: true });
  db.run(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, path TEXT, metadata TEXT, time_busy INTEGER,
      time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, time_archived INTEGER, time_compacting INTEGER, revert TEXT);
    CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, type TEXT, data TEXT);
    CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, data TEXT, session_id TEXT, type TEXT);
    CREATE TABLE session_inbox (session_id TEXT);
    CREATE TABLE job (session_id TEXT, status TEXT);
    INSERT INTO session_v2 (id, directory, time_busy, time_suspended) VALUES ('ses_owner', '/repo', 10, 10);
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
  before!: (event: object) => Effect.Effect<void>;
  kv = new Map<string, unknown>();
  actions: unknown[] = [];
  notes: Note[] = [];
  forms: Form.Info[] = [];
  cancelled: string[] = [];
  state: Form.State = { status: "pending" };
  title = "[ISSUES,REFUSALS] Work";
  directory = "/repo";
  child = false;
  waiting = false;
  failCreate = false;
  failTag = false;
  driving = false;
  pauseDrive = false;
  driveGate = Effect.runSync(Deferred.make<void>());
  binding?: string;
  flow?: { links: Record<string, number>; marks: Record<number, string> };

  session = {
    get: ({ sessionID: id }: { sessionID: string }) =>
      Effect.sync(() => ({
        id,
        title: this.title,
        location: { directory: this.directory },
        parentID: this.child ? "ses_parent" : undefined,
        time: { busy: DateTime.makeUnsafe(10) },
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
    synthetic: (note: Note) => Effect.sync(() => this.notes.push(note)),
    form: {
      create: (info: Form.Info) =>
        Effect.suspend(() => {
          this.forms.push(info);
          return this.failCreate ? Effect.fail("form unavailable") : Effect.succeed(info);
        }),
      get: () => Effect.sync(() => ({ state: this.state })),
      cancel: ({ formID }: { formID: string }) => Effect.sync(() => this.cancelled.push(formID)),
    },
  };

  tools = [
    {
      id: "opencode_session_tag",
      execute: (change: Change) =>
        Effect.sync(() => {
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
    set: (change: object) =>
      Effect.gen({ self: this }, function* () {
        this.driving = true;
        if (this.pauseDrive) yield* Deferred.await(this.driveGate);
        this.actions.push({ id, ...change });
      }),
    close: (change: object) =>
      Effect.sync(() => {
        this.actions.push({ id, ...change });
        return [{ lane: "ses_finished" }];
      }),
  });

  async load() {
    const ctx = {
      app: { channel: "test" },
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
            if (name === "execute.before") this.before = hook;
            else this.after = hook;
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
    } finally {
      if (was === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = was;
    }
  }

  offer() {
    return run(this.tool.execute(input, call));
  }

  async open() {
    await this.offer();
    await run(this.idle({ sessionID, background: [] }));
    await until(() => this.forms.length > 0);
  }

  async finish() {
    this.store.db.run(`
      UPDATE session_v2 SET time_idle = 20, idle_outcome = 'succeeded', time_suspended = NULL WHERE id = 'ses_owner';
      INSERT INTO session_message VALUES ('msg_idle', 'ses_owner', 2, 'idle', '{"outcome":"succeeded"}');
    `);
    await run(Deferred.succeed(this.gate, undefined));
  }

  send(type: string, id?: string, answer?: Form.Answer) {
    return run(PubSub.publish(this.bus, { type, data: { sessionID, id, answer } }));
  }

  async answer(answer?: Form.Answer) {
    this.state = answer ? { status: "answered", answer } : { status: "cancelled" };
    await this.send(answer ? "form.replied" : "form.cancelled", this.forms.at(-1)!.id, answer);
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
  expect(Schema.toJsonSchemaDocument(Input, { onExcessProperty: "error" }).schema.additionalProperties).toBe(false);
});

test("the handoff is root-only, single-use and exact, including labels and tool origin", async () => {
  host.child = true;
  expect(await host.offer().catch(String)).toContain("top-level");
  host.child = false;
  expect((await host.offer()).metadata).toEqual({ handoff: "done" });
  expect(await host.offer().catch(String)).toContain("already pending");
  expect(host.forms).toEqual([]);
  await run(host.idle({ sessionID, background: [] }));
  await run(host.idle({ sessionID, background: [] }));
  expect(host.forms).toEqual([
    {
      id: expect.stringMatching(/^frm_/u),
      sessionID,
      title: "Finished",
      metadata: { kind: "done", tool: { messageID: call.messageID, id: call.id } },
      fields: [
        {
          key: "q0",
          title: "Finished",
          description: input.summary,
          type: "string",
          custom: false,
          default: "closed",
          options: [
            { value: "closed", label: "Done (Recommended)" },
            { value: "research", label: "Research" },
            { value: "archived", label: "Archive" },
            { value: "recheck", label: "Double-check" },
            { value: "keep", label: "Not done" },
          ],
        },
      ],
    },
  ]);
  expect(host.notes).toEqual([]);
});

for (const state of ["closed", "research", "archived"]) {
  test(`${state}: waits for terminal idle, preserves flags and settles only once`, async () => {
    await host.open();
    await host.send("form.replied", "frm_foreign");
    await Bun.sleep(5);
    expect(host.waiting).toBe(false);
    await host.answer({ q0: state });
    await until(() => host.waiting);
    expect(host.actions).toEqual([]);
    expect(host.notes).toEqual([]);
    await host.finish();
    await until(() => host.notes.length === 1);
    await host.answer({ q0: "recheck" });
    await Bun.sleep(5);
    expect(host.actions).toEqual([
      { state, add: ["fix"] },
      { id: "drive", sessionID, on: false },
    ]);
    expect(host.title).toBe(`[${state.toUpperCase()},FIX,ISSUES,REFUSALS] Work`);
    expect(host.notes).toHaveLength(1);
    expect(host.notes[0]).toMatchObject({
      resume: false,
      metadata: { source: "done", state, formID: host.forms[0].id, callID: call.id },
    });
  });
}

const nonClosing: (Form.Answer | undefined)[] = [
  undefined,
  { q0: "keep" },
  { q0: "unknown" },
  { q0: ["closed"] },
  { q0: "closed", q1: true },
  { q0: "recheck" },
];
for (const answer of nonClosing) {
  test(`no close for ${JSON.stringify(answer)}; only Double-check resumes`, async () => {
    await host.open();
    await host.finish();
    await host.answer(answer);
    await until(() => host.notes.length === 1);
    expect(host.actions).toEqual([]);
    const recheck = answer?.q0 === "recheck";
    expect(host.notes[0]).toMatchObject({ resume: recheck, metadata: { state: recheck ? "recheck" : "keep" } });
  });
}

test("a newer execution withdraws the form, even if a late answer arrives", async () => {
  await host.open();
  await host.finish();
  await host.send("session.execution.started");
  await until(() => host.cancelled.length === 1);
  await host.answer({ q0: "closed" });
  await host.stop();
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("a superseded call cannot open a form", async () => {
  await host.offer();
  host.store.db.run("DELETE FROM session_part");
  await run(host.idle({ sessionID, background: [] }));
  expect(host.forms).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("preselects the recommendation without acting on it", async () => {
  await run(host.tool.execute({ ...input, recommend: "keep" }, call));
  await run(host.idle({ sessionID, background: [] }));
  const [field] = host.forms[0].fields;
  expect(field).toMatchObject({ default: "keep" });
  if (field.type !== "string") throw new Error("not a single choice");
  expect(field.options?.at(-1)?.label).toBe("Not done (Recommended)");
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("wrong agent or already closed cannot queue", async () => {
  expect(await run(host.tool.execute(input, { ...call, agent: "build/general" })).catch(String)).toContain("Collab");
  host.title = "[RESEARCH] Finished";
  expect(await host.offer().catch(String)).toContain("open, unparked");
  expect(host.forms).toEqual([]);
});

for (const sql of [
  "INSERT INTO job VALUES ('ses_owner','running')",
  "INSERT INTO session_inbox VALUES ('ses_owner')",
  "INSERT INTO session_v2 (id, parent_id, time_suspended) VALUES ('ses_lane','ses_owner',10)",
  "INSERT INTO session_v2 (id, parent_id) VALUES ('ses_lane','ses_owner'); INSERT INTO job VALUES ('ses_lane','running')",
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

test("scope disposal waits for confirmed drive-off and the receipt", async () => {
  host.pauseDrive = true;
  await host.open();
  await host.finish();
  await host.answer({ q0: "research" });
  await until(() => host.driving);
  const stopped = host.stop();
  await Bun.sleep(10);
  await run(Deferred.succeed(host.driveGate, undefined));
  await stopped;
  expect(host.actions.at(-1)).toEqual({ id: "drive", sessionID, on: false });
  expect(host.notes[0]).toMatchObject({ resume: false, metadata: { state: "research" } });
});

test("a reply published before the cache update only settles the matching answer", async () => {
  await host.open();
  await host.finish();
  await host.send("form.replied", host.forms[0].id, { q0: "research" });
  await until(() => host.waiting);
  host.state = { status: "answered", answer: { q0: "closed" } };
  await until(() => host.notes.length === 1);
  expect(host.actions).toEqual([]);
  expect(host.notes[0]).toMatchObject({ resume: false, metadata: { state: "keep" } });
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

test("reload withdraws instead of replaying the open offer", async () => {
  await host.open();
  await host.stop();
  expect(host.cancelled).toEqual([host.forms[0].id]);
  host.scope = await run(Scope.make());
  await host.load();
  await host.finish();
  await host.answer({ q0: "closed" });
  await host.stop();
  expect(host.actions).toEqual([]);
  expect(host.notes).toEqual([]);
});

test("a failed create frees the slot without resuming or acting on the old reply", async () => {
  host.failCreate = true;
  await host.open();
  await host.finish();
  await until(() => host.notes.length === 1);
  expect(host.notes[0].text).toContain("could not open");
  expect(host.notes[0].resume).toBe(false);
  host.notes.length = 0;
  host.store.db.run("DELETE FROM session_message WHERE type = 'idle'");
  host.failCreate = false;
  await host.open();
  await until(() => host.forms.length === 2);
  await host.send("form.replied", host.forms[0].id);
  await host.finish();
  await host.answer({ q0: "keep" });
  await until(() => host.notes.length === 1);
  expect(host.notes[0].metadata.formID).toBe(host.forms[1].id);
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
  expect(content).not.toContain("unrelated");
  await run(host.idle({ sessionID, background: [] }));
  await host.finish();
  await host.answer({ q0: "closed" });
  await until(() => host.notes.length === 1);
  expect(host.actions.slice(2)).toEqual([{ id: "lanes", sessionID, lanes: ["ses_finished"] }, { detach: true }]);
});

test("a replacement binding stays attached", async () => {
  host.binding = "old";
  await host.open();
  await host.finish();
  host.binding = "new";
  await host.answer({ q0: "archived" });
  await until(() => host.notes.length === 1);
  expect(host.actions).toHaveLength(2);
  expect(host.notes[0].text).toContain("binding changed");
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

for (const scenario of [
  "closed",
  "keep",
  "unobserved",
  "failed",
  "other-cwd",
  "other-use",
  "stale",
  "removed",
  "prior-use",
]) {
  test(`real worktree and tool receipts: ${scenario}`, async () => {
    const main = (host.directory = `${host.dir}/repo`);
    const dir = `${main}/.worktrees/example`;
    const shell = async (command: string, workdir?: string, content = "", { exit = 0, id = sessionID } = {}) => {
      const event = {
        sessionID: id,
        agent: "collab",
        tool: "shell",
        input: workdir ? { command, workdir } : { command },
      };
      await run(host.before(event));
      await run(
        host.after({
          ...event,
          status: "completed",
          result: { metadata: { status: "completed", exit }, content: [{ type: "text", text: content }] },
        }),
      );
    };
    git(host.dir, "init", "-b", "main", main);
    git(main, "config", "user.email", "test@example.invalid");
    git(main, "config", "user.name", "Test");
    git(main, "config", "commit.gpgSign", "false");
    git(main, "config", "core.hooksPath", "/dev/null");
    git(main, "commit", "--allow-empty", "-m", "base");
    const base = git(main, "rev-parse", "HEAD");
    const command = `git worktree add -b example -- ${dir} ${base}`;
    if (scenario === "prior-use") {
      git(main, "worktree", "add", "-b", "old", "--", dir, base);
      await shell("git status", dir, "", { id: "ses_other" });
      git(main, "worktree", "remove", "--", dir);
    }
    git(main, "worktree", "add", "-b", "example", "--", dir, base);
    if (scenario !== "unobserved") await shell(command, undefined, "", { exit: scenario === "failed" ? 1 : 0 });
    writeFileSync(`${dir}/file`, "work");
    git(dir, "add", "file");
    await shell("git commit -F - <<'EOF'\nwork\nEOF", dir, git(dir, "commit", "-m", "work"));
    git(main, "merge", "--ff-only", "example");
    if (scenario === "removed") {
      git(main, "worktree", "remove", "--", dir);
      git(main, "branch", "-d", "--", "example");
      expect((await host.offer()).content).not.toContain(dir);
      expect(host.kv.size).toBe(0);
      return;
    }
    await host.open();
    await host.finish();
    if (scenario === "other-cwd")
      host.store.db.run("INSERT INTO session_v2 (id, directory) VALUES ('ses_other', ?)", [dir]);
    if (scenario === "other-use") await shell("git status", dir, "", { id: "ses_other" });
    if (scenario === "stale") host.store.db.run("UPDATE session_v2 SET time_busy = 100 WHERE id = 'ses_owner'");
    await host.answer({ q0: scenario === "keep" ? "keep" : "closed" });
    if (scenario !== "stale") await until(() => host.notes.length === 1);
    else await until(() => host.waiting);
    expect(existsSync(dir)).toBe(scenario !== "closed" && scenario !== "prior-use");
    if (scenario === "closed") expect(host.notes[0].text).toContain("Removed");
  });
}
