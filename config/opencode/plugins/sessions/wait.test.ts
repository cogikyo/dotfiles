import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearOfCards, protect } from "../mail/admission.ts";
import { sweep } from "../mail/backstop.ts";
import { Consumer, register } from "../mail/consumer.ts";
import { Receipts } from "../mail/receipts.ts";
import { attach } from "../mail/store.ts";
import { assess } from "../mail/verdicts.ts";
import type { Flow } from "../workflow/state.ts";
import { picker } from "./decision.ts";
import { parked, proofName, waitName, type Park } from "./park.ts";
import { propose } from "./roles.ts";
import plugin from "./server.ts";

const root = "ses_root";
const directory = tmpdir();
const location = { directory, project: { id: "project" } };
const wait = {
  why: "Colab evaluation",
  next: "Read the scores",
  wake: { kind: "wait" },
  resume: true,
  basis: { remaining: "Only the scores remain", source: "msg_status#0", quote: "evaluation running" },
};
const manual = { why: wait.why, next: wait.next, wake: { kind: "manual" }, resume: false } as const;
const instructions = { instruction: { paths: ["/project/AGENTS.md"] } };

type Request = {
  name: string;
  directory: string;
  trigger: { type: string; at: string };
  action: { type: string; prompt: string; to: { session: string } };
};
type Tool = {
  name: string;
  input: Schema.Decoder<object>;
  output: Schema.Top;
  execute: (input: object, context: object) => Promise<{ content: string; output: { park?: Park; receipt?: string } }>;
};
type Message = { id?: string; role: string; content: { type: string; text: string }[] };
type Context = { sessionID: string; model: { providerID: string }; messages: Message[]; system: { text: string }[] };
type Event = { type: string; data: object; location?: { directory: string } };

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "session-wait-"));
  const file = path.join(dir, "db");
  const db = new Database(file);
  db.run(
    "CREATE TABLE session_message (session_id TEXT, id TEXT PRIMARY KEY, seq INTEGER, type TEXT, data TEXT, time_created INTEGER)",
  );
  db.run(`CREATE TABLE session_inbox (session_id TEXT, id TEXT, type TEXT, payload TEXT, delivery TEXT,
    wake_on_restart INTEGER, time_created INTEGER, enqueued_seq INTEGER)`);
  db.run("CREATE TABLE session_part (session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT)");
  db.run("CREATE TABLE event_sequence (aggregate_id TEXT, seq INTEGER)");
  db.run("INSERT INTO event_sequence VALUES (?, 1)", [root]);
  db.run("CREATE TABLE job (session_id TEXT, status TEXT)");
  db.run("CREATE TABLE kv (key TEXT, value TEXT)");
  db.run(`CREATE TABLE automation (id TEXT, session_id TEXT, name TEXT, status TEXT, next_due_at INTEGER, action TEXT,
    trigger TEXT, state TEXT, run_count INTEGER DEFAULT 0, last_message_id TEXT, last_run_at INTEGER, last_outcome TEXT,
    failures INTEGER DEFAULT 0, expires_at INTEGER, time_updated INTEGER)`);
  db.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT,
    time_busy INTEGER, time_idle INTEGER, workspace_id TEXT, idle_outcome TEXT, time_suspended INTEGER, time_compacting INTEGER,
    doorbell INTEGER DEFAULT 0, fork_session_id TEXT, time_archived INTEGER, time_created INTEGER DEFAULT 1, revert TEXT, model TEXT)`);
  const add = (id: string, metadata: object, parentID?: string) =>
    db.run(
      "INSERT INTO session_v2 (id, parent_id, directory, title, metadata) VALUES (?1, ?2, ?3, 'Release Work', ?4)",
      [id, parentID ?? null, directory, JSON.stringify(metadata)],
    );
  add(root, { unrelated: 42 });
  add("ses_child", {}, root);
  add("ses_peer", {});
  const state: { revert?: { messageID: string }; archived?: number } = {};
  const get = (id = root) => {
    const row = db
      .query<{ title: string; metadata: string; parent_id: string | null; time_busy: number | null }, [string]>(
        "SELECT * FROM session_v2 WHERE id = ?1",
      )
      .get(id)!;
    return {
      id,
      title: row.title,
      location,
      time: { archived: state.archived, busy: row.time_busy ?? undefined },
      revert: state.revert,
      parentID: row.parent_id ?? undefined,
      metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    };
  };
  let seq = 0;
  const append = (type: string, data: object, id?: string, sessionID = root) => {
    seq++;
    db.run("INSERT INTO session_message VALUES (?1, ?2, ?3, ?4, ?5, ?6)", [
      sessionID,
      id ?? `msg_${seq}`,
      seq,
      type,
      JSON.stringify(data),
      Date.now(),
    ]);
  };
  const deliver = (type: string, metadata: object, id?: string, text?: string) => append(type, { metadata, text }, id);
  deliver("user", {});
  const messages = (id: string): Message[] =>
    db
      .query<{ id: string; type: string }, [string]>(
        "SELECT id, type FROM session_message WHERE session_id = ?1 ORDER BY seq",
      )
      .all(id)
      .map((row) => ({ id: row.id, role: row.type === "assistant" ? "assistant" : "user", content: [] }));
  const kv = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => kv.get(key),
    set: async (key: string, value: unknown) => void kv.set(key, value),
    remove: async (key: string) => void kv.delete(key),
    scan: async () => ({ entries: [...kv].map(([key, value]) => ({ key, value })) }),
  };
  const calls: string[] = [];
  const requests: Request[] = [];
  const errors = { create: false, write: false };
  const hooks = { created: () => {}, listed: () => {} };
  const plan: { flow?: Flow } = {};
  const automation = {
    async create(request: Request) {
      if (errors.create) throw new Error("Automations disabled");
      requests.push(request);
      const id = `aut_${requests.length}`;
      calls.push(`create ${id}`);
      hooks.created();
      return { id };
    },
    async delete({ automationID }: { automationID: string }) {
      calls.push(`delete ${automationID}`);
      db.run("DELETE FROM automation WHERE id = ?", [automationID]);
    },
  };
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => get(sessionID),
    update: async ({ sessionID, metadata, title }: { sessionID: string; metadata: object; title?: string }) => {
      calls.push(`write ${sessionID}`);
      if (errors.write) throw new Error("Metadata write failed");
      db.run("UPDATE session_v2 SET metadata = ?2, title = coalesce(?3,title) WHERE id = ?1", [
        sessionID,
        JSON.stringify(metadata),
        title ?? null,
      ]);
    },
  };
  const fire = (n: number) => {
    const request = requests[n - 1];
    const id = `aut_${n}`;
    setSystemTime(Math.max(Date.now(), Date.parse(request.trigger.at) + 90_000));
    deliver(
      "user",
      { automation: { id, name: request.name, run: 1, dueAt: Date.parse(request.trigger.at), late: true } },
      `msg_${id}_1`,
    );
  };
  return {
    file,
    dir,
    db,
    calls,
    requests,
    errors,
    hooks,
    plan,
    state,
    session,
    storage,
    messages,
    automation,
    add,
    append,
    deliver,
    status: () => {
      const result = {
        status: "completed",
        metadata: { status: "completed", exit: 0 },
        content: [{ type: "text", text: "evaluation running" }],
      };
      db.run("INSERT OR REPLACE INTO session_message VALUES (?, 'msg_status', ?, 'assistant', ?, ?)", [
        root,
        ++seq,
        JSON.stringify({ content: [{ type: "tool", name: "shell", state: result }] }),
        Date.now(),
      ]);
    },
    request: () => {
      db.run("UPDATE session_v2 SET time_busy = ? WHERE id = ?", [Date.now(), root]);
      deliver("user", { parkMenu: true }, "msg_request", `${picker}{"kind":"manual"}`);
      deliver("assistant", {}, "msg_call");
      return { messageID: "msg_call" };
    },
    fire,
    get,
    metadata: () => get().metadata,
    park: () => parked(get().metadata),
  };
}

async function load(world: ReturnType<typeof fixture>) {
  const tools = new Map<string, Tool>();
  const questions: { state: string }[] = [];
  let context!: (event: Context) => Promise<void>;
  let prompt!: (event: { sessionID: string; metadata: object }) => Promise<void> | void;
  let subscribed: string[] = [];
  let next = Promise.withResolvers<Event | null>();
  const ctx = {
    location,
    app: { channel: "dev" },
    rpc: Object.assign(
      () => ({
        list: async () => {
          world.hooks.listed();
          return { questions };
        },
        state: async () => world.plan,
        get: async () => undefined,
      }),
      { register: async () => {} },
    ),
    experimental: { automation: world.automation },
    storage: world.storage,
    session: {
      ...world.session,
      context: async () => [],
      form: { list: async () => [] },
      hook: async (name: string, fn: typeof context & typeof prompt) => {
        if (name === "context") context = fn;
        if (name === "prompt") prompt = fn;
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (def: Tool) => void; update: () => void }) => void) =>
        fn({ add: (def) => tools.set(def.name, def), update: () => {} }),
    },
    event: {
      async *subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
        subscribed = types;
        signal.addEventListener("abort", () => next.resolve(null));
        while (!signal.aborted) {
          const event = await next.promise;
          if (!event) return;
          next = Promise.withResolvers<Event | null>();
          yield event;
        }
      },
    },
  };
  const before = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = world.file;
  try {
    const close = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
    return {
      close,
      questions,
      run: async (input: object, options: object = {}, name = "session_park") => {
        const tool = tools.get(name)!;
        if ("basis" in input && !("messageID" in options)) world.status();
        const result = await tool.execute(Schema.decodeUnknownSync(tool.input)(input), {
          sessionID: root,
          agent: "collab",
          ...options,
        });
        expect(Schema.is(tool.output)(result.output)).toBe(true);
        return result;
      },
      context: async (sessionID = root) => {
        const event: Context = {
          sessionID,
          model: { providerID: "anthropic" },
          messages: world.messages(sessionID),
          system: [],
        };
        await context(event);
        const notice = event.messages.findLast(({ id }) => id === undefined)?.content[0].text ?? "";
        return notice.split("\n").slice(2, -1).join("\n");
      },
      prepare: async (metadata: object) => {
        const session = world.get();
        await Effect.runPromise(Effect.promise(() => Promise.resolve(prompt({ sessionID: root, metadata }))));
        if (session.revert) delete world.state.revert;
      },
      emit: async (event: Event) => {
        expect(subscribed).toContain(event.type);
        next.resolve(event);
        await Bun.sleep(0);
      },
    };
  } finally {
    if (before === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = before;
  }
}

async function harness() {
  const world = fixture();
  const desk = JSON.stringify([directory, null]);
  globalThis.parkDesks!.set(desk, {
    waiting: async () => false,
    requests: async () => ({ forms: [], permissions: 0 }),
    create: () => Effect.die("Unexpected Park card"),
  });
  const first = await load(world);
  const instances = [first];
  return {
    ...world,
    ...first,
    reload: async () => {
      const instance = await load(world);
      instances.push(instance);
      return instance;
    },
    [Symbol.asyncDispose]: async () => {
      setSystemTime();
      globalThis.parkDesks!.delete(desk);
      for (const instance of instances) await instance.close?.();
      world.db.close();
      rmSync(world.dir, { recursive: true, force: true });
    },
  };
}

const promise = "I'll send the scores.";
const result = "The evaluation finished.";

function mailbox(h: Awaited<ReturnType<typeof harness>>) {
  const peer = "ses_peer";
  const box = new Receipts(h.file, ":memory:");
  const detach = attach(box);
  const unregister = register(box, location, { forms: async () => [], permissions: async () => [] });
  const consumer = new Consumer(box, {
    cold: () => false,
    clearOfCards,
    guard: () => "clear",
    authorize: () => true,
    reserve: () => () => {},
    outcome: () => "in-flight",
    synthetic: async ({ id, sessionID, text, description, metadata }) =>
      h.append("synthetic", { text, description, metadata }, id, sessionID),
  });
  const step = async (first = false) => {
    const event: Parameters<Consumer["step"]>[0] = { sessionID: root, first, messages: [] };
    const failure = await consumer.step(event, location);
    if (failure) throw failure.error;
    for (const message of event.messages) h.append("synthetic", message);
    return event.messages.map(({ metadata }) => metadata?.id);
  };
  let call = 0;
  const park = (condition: string, basis?: { source: string; quote: string }) => {
    const messageID = `msg_park${++call}`;
    h.append("assistant", { finish: "tool-calls" }, messageID);
    const wake = { kind: "blocked", on: peer, condition };
    if (basis) return h.run({ ...wait, wake, basis: { ...wait.basis, ...basis } }, { messageID });
    return Effect.runPromise(Effect.promise(() => h.run({ ...manual, wake, ask: true, resume: true }, { messageID })));
  };
  return {
    step,
    start: async () => {
      await h.session.update({ sessionID: root, metadata: { sessionRole: propose(root, "task", "Scores") } });
      h.deliver("user", {}, "msg_start", "Wait for the evaluation.");
      await park("Evaluation finished", { source: "msg_start", quote: "Wait for the evaluation." });
      await consumer.sweep();
    },
    promise: () =>
      box.send(
        { sessionID: peer, messageID: "msg_next", id: "next" },
        { to: root, kind: "info", subject: "Next", body: promise },
      ),
    read: async () => {
      await assess(box, { model: "test", ask: async () => ({ decision: "wake", note: "" }) }, consumer, {
        signal: new AbortController().signal,
        wake: () => {},
      });
      await consumer.sweep();
      h.append("assistant", { finish: "stop" });
    },
    complete: async (body = result) => {
      const wake = h.park()?.wake;
      if (wake?.kind !== "blocked") throw new Error("Missing first park");
      const done = box.send(
        { sessionID: peer, messageID: "msg_done", id: "done" },
        { to: root, kind: "info", subject: "Result", body, replyTo: wake.request, completed: true },
      );
      await consumer.sweep();
      h.db.run("UPDATE session_v2 SET time_busy = 3 WHERE id = ?", [root]);
      expect(await step(true)).toEqual([]);
      expect(await h.context()).toContain(done.id);
      expect(h.park()).toBeUndefined();
      return done;
    },
    retry: (source: string, quote = promise) => park("Scores ready", { source, quote }),
    offer: () => park("Scores ready"),
    [Symbol.dispose]: () => {
      unregister();
      detach();
      box.db.close();
    },
  };
}

test.each(["already read", "pending at quiet wait", "pending at Park offer"])(
  "a Contributor can wait quietly for the next result: promise %s",
  async (state) => {
    await using h = await harness();
    using mail = mailbox(h);
    await mail.start();
    const next = mail.promise();
    if (state === "already read") {
      await mail.read();
      expect(h.messages(root).some(({ id }) => id === next.id)).toBe(true);
    }
    const done = await mail.complete();
    if (state !== "already read") {
      const attempt = state === "pending at Park offer" ? mail.offer() : mail.retry(done.id, result);
      await rejects(attempt, /Read the pending mail at the next step/);
      expect(h.park()).toBeUndefined();
      expect(h.metadata().parkAsk).toBeUndefined();
      expect(await mail.step()).toEqual([next.id]);
    }
    await mail.retry(next.id);
    expect(h.park()?.wake).toMatchObject({
      kind: "blocked",
      on: "ses_peer",
      condition: "Scores ready",
      request: expect.any(String),
    });
  },
);

test.each([result, `${result} ${promise}`])("a completion cannot prove the next wait: %s", async (body) => {
  await using h = await harness();
  using mail = mailbox(h);
  await mail.start();
  const done = await mail.complete(body);
  await rejects(
    mail.retry(done.id, body === result ? result : promise),
    /only settles the earlier request.*separate promise, cite that letter.*don't offer Park or ask for new proof/,
  );
  expect(h.park()).toBeUndefined();
});

test("an open card blocks quiet waits and Park offers without releasing the pending promise", async () => {
  await using h = await harness();
  using mail = mailbox(h);
  await mail.start();
  mail.promise();
  const done = await mail.complete();
  h.questions.push({ state: "open" });
  await rejects(mail.retry(done.id, result), /leave active work, existing holds, open decisions and dismissals intact/);
  expect(await mail.step()).toEqual([]);
  await rejects(mail.offer(), /leave active work, existing holds, open decisions and dismissals alone/);
  expect(await mail.step()).toEqual([]);
  expect(h.metadata().parkAsk).toBeUndefined();
  expect(h.park()).toBeUndefined();
});

test("a job started during the card check blocks a quiet wait before mail is released", async () => {
  await using h = await harness();
  using mail = mailbox(h);
  await mail.start();
  mail.promise();
  const done = await mail.complete();
  h.hooks.listed = () => h.db.run("INSERT INTO job VALUES (?, 'running')", [root]);
  await rejects(mail.retry(done.id, result), /leave active work, existing holds, open decisions and dismissals intact/);
  expect(await mail.step()).toEqual([]);
  expect(h.park()).toBeUndefined();
});

test("a self-offer doesn't redirect to pending mail while a decision is settling", async () => {
  await using h = await harness();
  using mail = mailbox(h);
  await mail.start();
  mail.promise();
  await mail.complete();
  const release = protect(root);
  try {
    expect((await mail.offer()).content).toContain("Queued Park for review");
    expect(h.metadata().parkAsk).toBeDefined();
  } finally {
    release();
  }
});

test("a self-offer still queues Park without pending mail", async () => {
  await using h = await harness();
  using mail = mailbox(h);
  await mail.start();
  await mail.complete();
  expect((await mail.offer()).content).toContain("Queued Park for review");
  expect(h.metadata().parkAsk).toBeDefined();
  expect(h.park()).toBeUndefined();
});

test("wait uses an ownerless native one-shot, survives same-input requests and is never PM due", async () => {
  await using h = await harness();
  setSystemTime(new Date(2026, 11, 15, 10));
  const before = Date.now();
  const { content, output } = await h.run(wait);
  const at = Date.parse(h.requests[0].trigger.at);
  expect(at).toBeGreaterThanOrEqual(before + 30 * 60_000);
  expect(at).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
  expect(h.calls).toEqual(["create aut_1", "write ses_root"]);
  expect(h.requests[0]).toEqual({
    directory,
    name: waitName,
    trigger: { type: "at", at: new Date(at).toISOString() },
    action: { type: "prompt", prompt: expect.stringContaining("authorizes nothing"), to: { session: root } },
  });
  expect(h.park()).toMatchObject({ resume: true, by: root, wake: { kind: "wait", at, timer: "aut_1", lapses: 0 } });
  expect(output.receipt).toBe(content);
  expect(content).toMatch(/^Waiting: Colab evaluation · rechecks \d\d:\d\d or on any result · next: Read the scores$/u);
  expect(await h.context()).toBe(content);
  expect(await h.context()).toBe(content);
  setSystemTime(at + 60_000);
  expect(await h.context()).toBe(content);
  expect(h.metadata().unrelated).toBe(42);
  expect(JSON.parse((await h.run({ kind: "wait", due: true }, {}, "parked")).content).rows).toEqual([]);
  expect(JSON.parse((await h.run({ kind: "wait" }, {}, "parked")).content).rows).toHaveLength(1);
});

test("wait rejects impossible dates, invalid reasons, children, automation code and parking a peer", async () => {
  await using h = await harness();
  for (const at of [Date.now() + 59_000, "bad", 1e20]) {
    await rejects(h.run({ ...wait, wake: { kind: "wait", at } }), /minute|ISO/);
  }
  for (const why of ["", "  ", "line\nbreak", "a\u2028b", "🕙".repeat(121)]) {
    await rejects(h.run({ ...wait, why }), /120/);
  }
  for (const options of [{ sessionID: "ses_child" }, { agent: "build/general" }, { automation: { id: "aut_code" } }])
    await rejects(h.run(wait, options), /Collab|top-level/);
  await rejects(h.run({ ...wait, sessionID: "ses_peer" }), /own wait/);
  expect(h.calls).toEqual([]);
  await h.run({ ...wait, why: "🕙".repeat(120) });
  expect(h.park()?.why).toBe("🕙".repeat(120));
});

test("a result delivered during creation cancels the alarm on the next request, even across reload", async () => {
  await using h = await harness();
  h.hooks.created = () => h.deliver("synthetic", { source: "shell", state: "completed", jobID: "colab" });
  await h.run(wait);
  const other = await h.reload();
  const contexts = await Promise.all([h.context(), other.context()]);
  for (const text of contexts) expect(text).toContain("Wait result arrived: Colab evaluation · next: Read the scores");
  expect(h.park()).toBeUndefined();
  expect(h.metadata().lapsed).toBeUndefined();
  expect(h.calls).toEqual(["create aut_1", "write ses_root", "write ses_root", "delete aut_1"]);
  h.fire(1);
  expect(await other.context()).toContain("stale");
  await rejects(other.run(wait), /stale/);
  expect(h.calls).toHaveLength(4);
});

test("co-delivered results beat a deadline in either order", async () => {
  for (const first of [true, false]) {
    await using h = await harness();
    await h.run(wait);
    if (first) h.fire(1);
    h.deliver("user", { automation: { id: "aut_colab", name: "Colab finished" } });
    if (!first) h.fire(1);
    expect(await h.context()).toContain("result arrived");
    expect(h.park()).toBeUndefined();
    expect(h.metadata().lapsed).toBeUndefined();
  }
});

test.each([
  { type: "user", metadata: {} },
  { type: "synthetic", metadata: {} },
  { type: "synthetic", metadata: { source: "mail" } },
  { type: "synthetic", metadata: { source: "subagent", childID: "ses_child", state: "completed" } },
  { type: "synthetic", metadata: { source: "question", state: "answered" } },
  { type: "synthetic", metadata: { source: "terminal" } },
  { type: "synthetic", metadata: { source: "shell", state: "error" } },
])("injected instructions cannot consume a wait or displace input: %j", async ({ type, metadata }) => {
  await using h = await harness();
  h.deliver("synthetic", instructions);
  const { content } = await h.run(wait);
  expect(h.metadata().waitInput).toEqual({ id: "msg_1" });
  h.deliver("synthetic", instructions);
  expect(await h.context()).toBe(content);
  expect(h.calls).toEqual(["create aut_1", "write ses_root"]);
  h.deliver(type, metadata, "msg_result");
  h.deliver("synthetic", instructions);
  expect(await h.context()).toContain("Wait result arrived");
  expect(h.metadata().waitInput).toMatchObject({ id: "msg_result" });
  expect(h.park()).toBeUndefined();
  expect(h.calls.at(-1)).toBe("delete aut_1");
});

test("late deadlines survive a restart, rechecks and corrections cannot erase three lapses", async () => {
  await using h = await harness();
  let active: Awaited<ReturnType<typeof load>> = h;
  for (let n = 1; n <= 3; n++) {
    await active.run(wait);
    expect(h.park()?.wake).toMatchObject({ lapses: n - 1 });
    expect(await active.context()).toStartWith("Waiting:");
    await active.close?.();
    h.fire(n);
    active = await h.reload();
    const notice = await active.context();
    expect(notice).toContain(`Wait deadline reached (${n}/3): Colab evaluation · next: Read the scores`);
    expect(h.park()).toBeUndefined();
    h.deliver("synthetic", instructions);
    h.deliver("synthetic", { source: "question", state: "check" });
    expect(await active.context()).toBe(notice);
    expect(h.metadata().waitInput).toEqual({ id: `msg_aut_${n}_1`, notice });
    expect(h.metadata().lapsed).toBe(n);
  }
  await rejects(active.run(wait), /question/);
  expect(h.requests).toHaveLength(3);
  h.deliver("synthetic", { source: "mail" });
  await active.context();
  expect(h.metadata().lapsed).toBeUndefined();
  await active.run(wait);
  expect(h.park()?.wake).toMatchObject({ lapses: 0 });
});

test("replacement and explicit clearing cancel only the superseded alarm", async () => {
  await using h = await harness();
  const at = new Date(Date.now() + 120_000).toISOString();
  await h.run(wait);
  await h.run({ ...wait, wake: { kind: "wait", at } });
  expect(h.requests[1]?.trigger.at).toBe(at);
  expect(h.calls.slice(-3)).toEqual(["create aut_2", "write ses_root", "delete aut_1"]);
  h.fire(1);
  const saved = h.metadata();
  expect(await h.context()).toContain("stale");
  expect(h.metadata()).toEqual(saved);
  await h.run({ clear: true });
  expect(h.calls.at(-1)).toBe("delete aut_2");
  await h.run(manual, h.request());
  h.fire(2);
  const notice = await h.context();
  expect(notice).toContain("stale");
  expect(notice).toContain("Stay parked");
  await rejects(h.run(wait), /deliberate park/);
  expect(h.park()?.wake.kind).toBe("manual");
});

test("failed creation or replacement leaves the previous wait and timer intact", async () => {
  await using h = await harness();
  await h.run(wait);
  const saved = h.metadata();
  h.errors.create = true;
  await rejects(h.run(wait), /disabled/);
  h.errors.create = false;
  h.errors.write = true;
  await rejects(h.run(wait), /write failed/);
  expect(h.calls).toEqual(["create aut_1", "write ses_root", "create aut_2", "write ses_root", "delete aut_2"]);
  expect(h.metadata()).toEqual(saved);
  h.errors.write = false;
  await h.run(manual, h.request());
  expect(h.calls.at(-1)).toBe("delete aut_1");
});

test("a deliberate hold arriving during creation wins and removes the uncommitted timer", async () => {
  await using h = await harness();
  const park = { ...manual, at: 1, by: "ses_pm" };
  h.hooks.created = () => {
    h.db.run("UPDATE session_v2 SET metadata = ?1 WHERE id = ?2", [JSON.stringify({ park }), root]);
  };
  await rejects(h.run(wait), /session changed/);
  expect(h.calls).toEqual(["create aut_1", "delete aut_1"]);
  expect(h.park()).toEqual(park);
});

test("fork and foreign events cannot cancel the root; duplicate local admissions cancel once", async () => {
  await using h = await harness();
  await h.run(wait);
  h.add("ses_fork", h.metadata());
  await h.emit({ type: "session.forked", data: { sessionID: "ses_fork", parentID: root }, location });
  expect(h.get("ses_fork").metadata).toEqual({ unrelated: 42 });
  const event = {
    type: "session.inbox.enqueued",
    data: { sessionID: root, inboxID: "msg_human", item: { type: "user", payload: {} } },
  };
  await h.emit({ ...event, location: { directory: "/elsewhere" } });
  await h.emit({ ...event, data: { ...event.data, inboxID: "msg_1" } });
  await h.emit({
    ...event,
    data: { ...event.data, item: { type: "user", payload: { metadata: { automation: { id: "aut_1" } } } } },
  });
  expect(h.calls).toEqual(["create aut_1", "write ses_root", "write ses_fork"]);
  const other = await h.reload();
  await Promise.all([h.emit(event), other.emit(event)]);
  expect(h.park()).toBeUndefined();
  expect(h.calls.filter((entry) => entry.startsWith("delete"))).toEqual(["delete aut_1"]);
  h.deliver("user", {}, "msg_human");
  expect(await h.context()).toContain("result arrived");
});

test("closing a waiting session cancels the alarm and ignores its late delivery", async () => {
  await using h = await harness();
  await h.run(wait);
  await h.run({ state: "closed" }, {}, "session_tag");
  expect(h.get().title).toStartWith("[CLOSED]");
  expect(h.park()).toBeUndefined();
  expect(h.calls.at(-1)).toBe("delete aut_1");
  await rejects(h.prepare({ automation: { name: waitName, id: "aut_1" } }), /cancelled before prompt/);
  h.fire(1);
  expect(await h.context()).toContain("stale");
});

test("an assigned Owner can schedule a job wait and keep the assignment on early completion", async () => {
  await using h = await harness();
  const sessionRole = propose(root, "owner", "Reviews");
  h.db.run("UPDATE session_v2 SET metadata = ?1 WHERE id = ?2", [JSON.stringify({ sessionRole }), root]);
  await h.run(wait);
  expect(h.park()?.wake.kind).toBe("wait");
  h.deliver("synthetic", { source: "shell", state: "completed" });
  expect(await h.context()).toContain("Wait result arrived");
  expect(h.metadata().sessionRole).toEqual(sessionRole);
  expect(h.calls.at(-1)).toBe("delete aut_1");
});

test("staging undo cancels only the wait and blocks even a selected timer before the host commits undo", async () => {
  await using h = await harness();
  await h.run(wait);
  const automation = { name: waitName, id: "aut_1" };
  await h.prepare({ automation });
  const revert = { messageID: "msg_1" };
  h.state.revert = revert;
  await h.emit({ type: "session.revert.staged", data: { sessionID: root, revert }, location });
  expect(h.calls.slice(-2)).toEqual(["delete aut_1", "write ses_root"]);
  expect(h.metadata()).toEqual({ unrelated: 42 });
  await rejects(h.prepare({ automation }), /cancelled before prompt/);
  expect(h.state.revert).toEqual(revert);
  await rejects(h.run(wait), /staged undo/);
  await h.run(manual, h.request());
  await h.emit({ type: "session.revert.staged", data: { sessionID: root, revert }, location });
  expect(h.park()?.wake.kind).toBe("manual");
  await h.prepare({});
  expect(h.state.revert).toBeUndefined();
});

test("a restart or missed event cannot let a wait prompt consume a staged undo", async () => {
  await using h = await harness();
  await h.run(wait);
  await h.close?.();
  h.state.revert = { messageID: "msg_1" };
  const restarted = await h.reload();
  await rejects(restarted.prepare({ automation: { name: waitName, id: "aut_1" } }), /cancelled before prompt/);
  expect(h.state.revert).toBeDefined();
  expect(h.calls.slice(-2)).toEqual(["delete aut_1", "write ses_root"]);
  expect(h.park()).toBeUndefined();
});

test("external close or native archive cancels waits without touching other parks", async () => {
  for (const type of ["session.renamed", "session.archived"]) {
    for (const input of [manual, wait]) {
      await using h = await harness();
      await h.run(input, input === manual ? h.request() : {});
      const title = "[RESEARCH] Review";
      if (type === "session.renamed") h.db.run("UPDATE session_v2 SET title = ?1 WHERE id = ?2", [title, root]);
      else h.state.archived = Date.now();
      await h.emit({ type, data: { sessionID: root, title }, location });
      if (input === manual) {
        expect(h.park()?.wake.kind).toBe("manual");
        expect(h.calls).toEqual(["write ses_root"]);
      } else {
        expect(h.park()).toBeUndefined();
        expect(h.calls.slice(-2)).toEqual(["delete aut_1", "write ses_root"]);
        await rejects(h.prepare({ automation: { name: waitName, id: "aut_1" } }), /cancelled before prompt/);
      }
    }
  }
});

const condition = "The evaluation finished";
const approval = "Check the evaluation every ten minutes and tell me when it finishes or breaks.";
const check = { kind: "dependency", on: condition, automation: "aut_check" } as const;
const steps = `Watch Scores: wait for the evaluation
Draft · A missed result delays the scores.
1 self: Read Scores: report the result
  - ${approval}`;

async function watch(role: "task" | "owner" = "task") {
  const h = await harness();
  await h.session.update({ sessionID: root, metadata: { sessionRole: propose(root, role, "Scores") } });
  h.db.run("UPDATE session_v2 SET time_busy = ? WHERE id = ?", [Date.now(), root]);
  h.db.run(
    `INSERT INTO automation (id, session_id, name, status, next_due_at, action, trigger)
      VALUES ('aut_check', ?, ?, 'active', ?, ?, ?)`,
    [
      root,
      proofName,
      Date.now() + 600_000,
      JSON.stringify({ type: "code", code: "return", args: { condition } }),
      JSON.stringify({ type: "every", every: "10 minutes" }),
    ],
  );
  h.deliver("user", {}, "msg_approval", approval);
  const basis = { remaining: "Only this check can show the result", source: "msg_approval", quote: approval };
  const input = { why: "Checking scores every 10 minutes", next: wait.next, resume: true, wake: check, basis };
  let call = 0;
  const register = (change: object = {}) => {
    const messageID = `msg_watch${++call}`;
    h.append("assistant", { finish: "tool-calls" }, messageID);
    return Effect.runPromise(Effect.promise(() => h.run({ ...input, ...change }, { messageID })));
  };
  const set = (values: Record<string, string | number | null>) => {
    for (const [column, value] of Object.entries(values))
      h.db.run(`UPDATE automation SET ${column} = ? WHERE id = 'aut_check'`, [value]);
  };
  const from = { id: "aut_check", name: proofName };
  const land = (automation = from) =>
    h.deliver("synthetic", { source: "automation", automation }, `msg_${automation.id}_1_send`, "Check finished.");
  const finish = (state: object) => {
    const now = Date.now();
    set({
      status: "done",
      next_due_at: null,
      run_count: 1,
      last_message_id: "msg_aut_check_1_send",
      last_run_at: now,
      last_outcome: "fired",
      state: JSON.stringify(state),
      time_updated: now,
    });
  };
  const due = async () =>
    JSON.parse((await h.run({ kind: "dependency", due: true }, {}, "parked")).content).rows as { because: string }[];
  return { ...h, basis, register, set, land, finish, due, [Symbol.asyncDispose]: h[Symbol.asyncDispose] };
}

type Watch = Awaited<ReturnType<typeof watch>>;

function approve(h: Watch) {
  const item = {
    type: "tool",
    id: "call_plan",
    name: "workflow",
    state: {
      status: "completed",
      input: { propose: steps },
      metadata: { handoff: "workflow", workflow: { id: "frm_plan" } },
    },
  };
  h.append("assistant", { content: [item] }, "msg_plan");
  h.deliver("synthetic", { source: "workflow", state: "approved", formID: "frm_plan", callID: "call_plan" });
  h.plan.flow = {
    rev: 1,
    approval: "frm_plan",
    source: steps,
    status: "active",
    marks: {},
    ticks: {},
    rounds: {},
    links: {},
  };
  return { ...h.basis, source: "msg_plan#0", step: 1 };
}

function answer(h: Watch) {
  const source = "qst_approval1";
  const metadata = { source: "question", id: source, state: "answered", by: "user", via: "tui" };
  h.deliver("synthetic", metadata, undefined, `Cullyn answered.\nChoice: ${approval}`);
  return { ...h.basis, source };
}

test.each([
  ["message", "task", (h: Watch) => h.basis],
  ["card answer", "task", answer],
  ["running workflow", "task", approve],
  ["message", "owner", (h: Watch) => h.basis],
] as const)("an approved check is the only pick needed to park on it: %s, %s", async (_, role, cite) => {
  await using h = await watch(role);
  const { content } = await h.register({ basis: cite(h) });
  expect(h.park()).toMatchObject({ wake: check, resume: true });
  expect(h.park()?.check).toBeUndefined();
  expect(content).toContain("Checking scores every 10 minutes");
  h.set({ run_count: 3, last_run_at: Date.now(), last_outcome: "fired", state: '{"seen":3}' });
  expect(await h.context()).toContain("Parked: Checking scores every 10 minutes");
  expect(await h.due()).toEqual([]);
  expect(h.calls.filter((entry) => !entry.startsWith("write"))).toEqual([]);
});

test.each<[string, (h: Watch) => object | void, RegExp]>([
  ["no basis", () => ({ basis: undefined }), /give basis/],
  ["an Owner without basis", () => ({ basis: undefined }), /give basis/],
  ["words Cullyn never said", (h) => ({ basis: { ...h.basis, quote: "Watch it forever" } }), /quote where Cullyn/],
  [
    "an approval relayed by mail",
    (h) => {
      h.deliver("synthetic", { source: "mail" }, "msg_mail", approval);
      return { basis: { ...h.basis, source: "msg_mail" } };
    },
    /Mail and assignments don't count/,
  ],
  ["a freeze", () => ({ resume: false }), /require resume:true/],
  ["a bare condition", () => ({ wake: { kind: "dependency", on: condition } }), /skips review/],
  ["Cullyn's signal", () => ({ wake: { kind: "dependency", on: condition, human: true } }), /skips review/],
  ["a proposal", () => ({ ask: true, basis: undefined }), /can't propose a scheduled check/],
  ["another session", () => ({ sessionID: "ses_peer" }), /skips review/],
  ["another condition", () => ({ wake: { ...check, on: "Something else" } }), /fresh self-owned/],
  ["another session's check", (h) => h.set({ session_id: "ses_peer" }), /fresh self-owned/],
  ["a check that already ran", (h) => h.set({ run_count: 1 }), /fresh self-owned/],
  ["an ordinary automation", (h) => h.set({ name: "Scores" }), /fresh self-owned/],
  ["a running job", (h) => void h.db.run("INSERT INTO job VALUES (?, 'running')", [root]), /leave active work/],
  [
    "a running child",
    (h) => void h.db.run("UPDATE session_v2 SET time_busy = 1 WHERE id = 'ses_child'"),
    /leave active work/,
  ],
  ["an open card", (h) => void h.questions.push({ state: "open" }), /open decisions/],
  ["a dismissed card", (h) => h.deliver("synthetic", { source: "question", state: "dismissed" }), /dismissals intact/],
  [
    "other ready steps",
    (h) => {
      const basis = approve(h);
      h.plan.flow = { ...h.plan.flow!, source: `${steps}\n2 self: Write Notes: independent work\n  after: none` };
      return { basis };
    },
    /one remaining ready step/,
  ],
])("a check can't skip the menu with %s", async (name, change, error) => {
  await using h = await watch(name.startsWith("an Owner") ? "owner" : "task");
  const before = h.calls.length;
  await rejects(async () => h.register(change(h) ?? {}), error);
  expect(h.park()).toBeUndefined();
  expect(h.calls.slice(before)).toEqual([]);
});

test("waiting mail is read before parking on a check", async () => {
  await using h = await watch();
  using mail = mailbox(h);
  const next = mail.promise();
  await rejects(h.register(), /Read the pending mail at the next step/);
  expect(h.park()).toBeUndefined();
  expect(await mail.step()).toEqual([next.id]);
  await h.register();
  expect(h.park()?.wake).toEqual(check);
});

test.each([
  ["proof", { proof: "Score 0.9", failure: null }],
  ["failure", { failure: "The job was killed" }],
])("a check's verified %s ends the park once", async (kind, state) => {
  await using h = await watch();
  await h.register();
  h.land();
  const waiting = h.context();
  while (!globalThis.pendingReceipts!.has(root)) await Bun.sleep(0);
  expect(h.park()).toBeDefined();
  h.finish(state);
  sweep();
  const notice = await waiting;
  expect(h.park()).toBeUndefined();
  expect(await h.context()).toBe(notice);
  if (kind === "proof") {
    expect(notice).toContain('Park cleared by check msg_aut_check_1_send reporting "Score 0.9"');
    expect(notice).toContain("Resume only the approved next step");
    expect(h.metadata().parkHold).toBeUndefined();
    return;
  }
  expect(notice).toContain('reporting failure "The job was killed"');
  expect(notice).toContain("don't treat its condition as met");
  expect(notice).toContain("Bring next back to Cullyn");
  expect(notice).not.toContain("Resume only");
  h.set({ status: "active", next_due_at: Date.now() + 600_000, run_count: 0, state: null });
  await rejects(h.register(), /existing holds/);
  h.deliver("user", {}, "msg_retry", "Try again.");
  await h.register();
  expect(h.park()?.wake).toEqual(check);
});

test.each<[string, object, string]>([
  ["no result", {}, "msg_aut_check_1_send"],
  ["blank proof", { proof: " " }, "msg_aut_check_1_send"],
  ["both results", { proof: "Score 0.9", failure: "The job was killed" }, "msg_aut_check_1_send"],
  ["a failure that isn't text", { failure: { code: 1 } }, "msg_aut_check_1_send"],
  ["another run's receipt", { proof: "Score 0.9" }, "msg_aut_check_7_send"],
])("a check that stops with %s stays parked for repair", async (_, state, receipt) => {
  await using h = await watch();
  await h.register();
  h.land();
  h.finish(state);
  h.set({ last_message_id: receipt });
  const notice = await h.context();
  expect(notice).toContain("Stay parked");
  expect(notice).not.toContain("Park cleared");
  expect(h.park()?.wake).toEqual(check);
  expect(h.metadata().parkHold).toBeUndefined();
  expect((await h.due())[0].because).toStartWith("REPAIR ONLY: Park proof stopped without one verified");
});

test("a check that prompts without finishing stays parked for repair", async () => {
  await using h = await watch();
  await h.register();
  h.land();
  h.set({ run_count: 1, last_run_at: Date.now(), last_outcome: "fired", last_message_id: "msg_aut_check_1_send" });
  expect(await h.context()).toContain("Stay parked");
  expect(h.park()?.wake).toEqual(check);
  const alert = "REPAIR ONLY: Park proof sent a prompt without `done: true`";
  expect((await h.due())[0].because).toStartWith(alert);
  h.set({ run_count: 2, last_outcome: "failed", failures: 1 });
  expect((await h.due())[0].because).toStartWith(alert);
});

test("another automation's result can't end a check's park", async () => {
  await using h = await watch();
  await h.register();
  h.land({ id: "aut_other", name: proofName });
  expect(await h.context()).toContain("Stay parked");
  expect(h.park()?.wake).toEqual(check);
  expect(await h.due()).toEqual([]);
});

test("Cullyn's message ends the park, deletes the check and leaves a late result stale", async () => {
  await using h = await watch();
  await h.register();
  const item = { type: "user", payload: {} };
  await h.emit({
    type: "session.inbox.enqueued",
    data: { sessionID: root, inboxID: "msg_human", item },
    location,
  });
  expect(h.park()).toBeUndefined();
  expect(h.calls.filter((entry) => entry.startsWith("delete"))).toEqual(["delete aut_check"]);
  h.deliver("user", {}, "msg_human", "Stop waiting.");
  expect(await h.context()).toContain("Park cleared by user input");
  h.land();
  expect(await h.context()).toContain("stale");
  expect(h.park()).toBeUndefined();
});

test("a failure that lands with Cullyn's message is never reported as proof", async () => {
  await using h = await watch();
  await h.register();
  h.finish({ failure: "The job was killed" });
  h.land();
  h.deliver("user", {}, "msg_human", "How is it going?");
  const notice = await h.context();
  expect(notice).toContain("Park cleared by user input");
  expect(notice).not.toContain("reporting");
  expect(h.metadata().parkHold).toBeUndefined();
});
