import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import type { SessionRetryDecision } from "@opencode/plugin/promise/session";
import { Effect } from "effect";
import { format, pick, policy, restrict, type Ref } from "../lanes/pick.ts";
import { writeProviderCache } from "../usage/cache.ts";
import { alignment } from "./align.ts";
import { replace, resolved } from "./choices.ts";
import { recovery } from "./recovery.ts";
import { fallback as picks } from "./picks.ts";
import { assign, observe } from "./switches.ts";
import { timers } from "./wait.ts";
import { serial } from "./writes.ts";

const astra = { providerID: "openai", id: "gpt-6.3-astra", variant: "xhigh" };
const neon = { providerID: "agy", id: "gemini-4-neon", variant: "xhigh" };
const opus = { providerID: "anthropic-personal", id: "claude-opus-5-6", variant: "xhigh" };
const fable = { ...opus, id: "claude-fable-5-2" };
const pooled = { ...fable, providerID: "claude" };
const allowed = picks.map(({ modelID }) => modelID);
const catalog = [astra, neon, opus, fable].map(({ providerID, id }) => ({
  providerID,
  id,
  variants: [{ id: "xhigh" }],
  status: "active",
  time: { released: 0 },
}));
const cap = (id: string) =>
  writeProviderCache(id, {
    account: id === "openai" ? dir : undefined,
    fetchedAt: Date.now(),
    usage: { id, label: id, windows: [{ label: "W", usedPercent: 100 }] },
  });

let dir: string;
let db: Database;
let cache: string | undefined;
let state: string | undefined;
beforeEach(async () => {
  cache = process.env.XDG_CACHE_HOME;
  state = process.env.XDG_STATE_HOME;
  dir = mkdtempSync("/tmp/opencode/child-fallback-");
  process.env.XDG_CACHE_HOME = dir;
  process.env.XDG_STATE_HOME = dir;
  await writeProviderCache("openai", {
    account: dir,
    fetchedAt: Date.now(),
    usage: { id: "openai", label: "OpenAI", windows: [{ label: "W", usedPercent: 20 }] },
  });
  db = new Database(`${dir}/db`);
  db.run(`
    CREATE TABLE session_v2(id TEXT, parent_id TEXT, fork_session_id TEXT, title TEXT, time_suspended INTEGER, time_updated AS (0));
    CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_updated AS (0));
    CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, data TEXT);
    CREATE TABLE session_inbox(session_id TEXT);
    INSERT INTO session_v2 VALUES('child','parent',NULL,NULL,1), ('parent',NULL,NULL,NULL,NULL);
    INSERT INTO session_message VALUES('ask','child','user','{}',1);
  `);
});
afterEach(() => {
  db.close();
  if (cache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = cache;
  if (state === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = state;
  rmSync(dir, { recursive: true, force: true });
});

test("a capped pooled launch uses the first open pick and reports the actual seat", async () => {
  await Promise.all(["anthropic", opus.providerID, "anthropic-cullyn"].map(cap));
  const picked = await pick({ model: format(pooled) }, catalog);
  expect(picked).toMatchObject({ model: format(astra), note: expect.stringContaining(format(astra)) });
});

test("resume moves a capped lane and ignores its original card on follow-up", async () => {
  await Promise.all(["anthropic", opus.providerID, "anthropic-cullyn"].map(cap));
  const card = { step: 2, token: format(pooled) };
  expect(await pick({ card, resume: { current: fable, stored: pooled } }, catalog)).toMatchObject({
    model: format(astra),
  });
  expect(await pick({ card, resume: { current: astra, stored: pooled } }, catalog)).toMatchObject({
    model: format(astra),
  });
});

test("the same model on a listed account, then Cursor, precedes the shared queue", async () => {
  const trend = { ...opus, providerID: "anthropic" };
  const cursor = { ...catalog[2], providerID: "cursor", variants: [] };
  const models = [...catalog, { ...catalog[2], ...trend }, cursor];
  const resume = { current: trend, stored: { ...opus, providerID: "claude" } };
  await cap(trend.providerID);
  expect(await pick({ resume }, models)).toMatchObject({ model: format(opus) });
  await cap(opus.providerID);
  expect(await pick({ resume }, models)).toMatchObject({ model: `cursor/${opus.id}` });
  await writeProviderCache("cursor", {
    fetchedAt: Date.now(),
    usage: { id: "cursor", label: "Cursor", windows: [{ label: "O", usedPercent: 100 }] },
  });
  expect(await pick({ resume }, models)).toMatchObject({ model: format(astra) });
});

test("the queue skips missing variants, deprecated models and caps; Opus resolves to a real account", async () => {
  await cap("openai");
  const models = [...catalog, { ...catalog[2], providerID: "anthropic", variants: [] }];
  const launch = { model: format(astra) };
  expect(await pick(launch, models)).toMatchObject({ model: format(opus) });
  await cap(opus.providerID);
  expect(await pick(launch, models)).toMatchObject({ model: format(neon) });
  models[1] = { ...models[1], status: "deprecated" };
  expect(await pick(launch, models)).toHaveProperty("error");
});

test("direct accounts, explicit locks and running prompts never change seats", async () => {
  expect(await pick({ model: format(opus) }, catalog)).toMatchObject({ fallback: [] });
  expect(await pick({ model: format(astra), fallback: [] }, catalog)).toMatchObject({ fallback: [] });
  await Promise.all([cap("openai"), cap(opus.providerID)]);
  expect(await pick({ model: format(astra), fallback: [] }, catalog)).toHaveProperty("error");
  expect(await pick({ model: format(opus) }, catalog)).toHaveProperty("error");
  expect(await pick({ resume: { current: opus, stored: opus } }, catalog)).toHaveProperty("error");
  const resume = { current: astra, running: true };
  expect(await pick({ resume }, catalog)).toMatchObject({ model: format(astra) });
  expect(await pick({ model: format(neon), resume }, catalog)).toHaveProperty("error");
  expect(policy([], allowed)).toEqual([]);
  expect(policy([neon.id], allowed)).toEqual([neon.id]);
  expect(policy("bad")).toEqual([]);
});

test("only exhausted unrestricted launches suggest pools outside the queue", async () => {
  await Promise.all([cap("openai"), cap("agy"), cap(opus.providerID)]);
  const models = [...catalog, { ...catalog[0], providerID: "local", id: "other" }];
  const model = format(astra);
  expect(await pick({ model }, models)).toMatchObject({
    error: expect.stringContaining("Pools with headroom:\n- local/other"),
  });
  for (const result of await Promise.all([
    pick({ model, fallback: [] }, models),
    pick({ model, fallback: allowed }, models),
    pick({ model: format(opus) }, models),
    pick({ resume: { current: astra } }, models),
  ]))
    expect(result).toMatchObject({ error: expect.not.stringContaining("Pools with headroom") });
});

function builder(...models: Ref[]) {
  db.run("INSERT INTO session_v2 VALUES('builder','parent',NULL,NULL,NULL)");
  const insert = db.query("INSERT INTO session_message VALUES(?,'builder','assistant',?,?)");
  for (const [i, model] of models.entries())
    insert.run(`b${i}`, JSON.stringify({ model, agent: "build/general" }), i + 1);
}

const seats = (list?: string[]) => restrict(`${dir}/db`, "parent", "review/general", list);

test("review substitutions need explicit permission and exclude current and prior builder models", async () => {
  expect(await seats(allowed)).toEqual([]);
  builder(astra, opus);
  expect(await seats()).toEqual([]);
  expect(await seats(allowed)).toEqual([neon.id]);
  await cap(opus.providerID);
  expect(await pick({ model: format(pooled), fallback: await seats(allowed) }, catalog)).toMatchObject({
    model: format(neon),
  });
  expect(await pick({ model: format(pooled), fallback: await seats([astra.id]) }, catalog)).toHaveProperty("error");
});

const quota = { type: "provider.quota", message: "Out of credits" };

async function harness(agent = "build/general", laneFallback: unknown = allowed) {
  const session = {
    id: "child",
    agent,
    parentID: agent === "collab" ? undefined : "parent",
    model: fable as Ref,
    metadata: { laneFallback, pinned: false },
    time: { created: 1, busy: 1 },
  };
  const hooks: Record<string, (event: unknown) => Promise<void>> = {};
  const switched: Ref[] = [];
  const ctx = {
    session: {
      get: async () => structuredClone(session),
      hook: (name: string, fn: (typeof hooks)[string]) => {
        hooks[name] = fn;
      },
      switchModel: async ({ model }: { model: Ref }) => {
        switched.push(model);
        session.model = model;
      },
    },
    model: { list: async () => ({ data: catalog }) },
  };
  const api = await recovery(ctx as never, `${dir}/db`, (error) => {
    throw error;
  });
  const retry = (attempt = 2, error: unknown = quota, kind = "primary", model = session.model) =>
    Effect.gen(function* () {
      const event = {
        sessionID: session.id,
        agent,
        model,
        attempt,
        error,
        decision: { retry: true, delay: 1000 } as SessionRetryDecision,
      };
      yield* Effect.promise(async () => hooks["model.request"]({ ...event, kind }));
      yield* Effect.promise(async () => hooks.retry(event));
      return event.decision;
    });
  return { api, ctx, session, switched, retry };
}

test("a failed primary switches in place and exhausts the queue without parking a child", async () => {
  const { api, switched, retry, session } = await harness();
  await Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* retry()).toEqual({ retry: true, delay: 0 });
      expect(yield* retry(3)).toEqual({ retry: true, delay: 0 });
      expect(yield* retry(4)).toEqual({ retry: true, delay: 0 });
      expect(yield* retry(5)).toEqual({ retry: false });
    }),
  );
  expect(switched).toEqual([opus, astra, neon]);
  Object.assign(session, { outcome: "failed" });
  const settle = api.settle({ type: "session.execution.failed", data: { sessionID: "child", error: quota } } as never);
  await settle?.({
    set: () => {
      throw new Error("parked a child");
    },
  } as never);
});

async function root() {
  const { ctx, session, switched } = await harness("collab");
  const location = { directory: dir };
  Object.assign(session, { location, time: { created: 1, busy: 2, idle: 3 } });
  db.run("ALTER TABLE session_message ADD COLUMN time_created INTEGER");
  const moved = Promise.withResolvers<void>();
  const host = {
    ...ctx,
    app: { channel: "dev" },
    location,
    session: {
      ...ctx.session,
      switchModel: async (input: { model: Ref }) => {
        db.run("INSERT INTO session_message VALUES ('move', ?, 'model-switched', ?, 2, ?)", [
          session.id,
          JSON.stringify({ previous: session.model, model: input.model }),
          Date.now() + 1,
        ]);
        await ctx.session.switchModel(input);
        moved.resolve();
      },
    },
  };
  const file = `${dir}/db`;
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = file;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
  });
  return { host, file, session, switched, moved };
}

test("a limit-card switch keeps the default if the next session read fails", async () => {
  const { host, session, switched } = await root();
  session.model = neon;
  const choice = replace(undefined, neon, crypto.randomUUID());
  vi.spyOn(host.session, "get")
    .mockResolvedValueOnce(structuredClone(session))
    .mockRejectedValueOnce(new Error("read failed"));
  const failure = await assign(host as never, session.id, astra).catch((error: unknown) => String(error));
  expect(failure).toBe("Error: read failed");
  expect(switched).toEqual([astra]);
  expect(await observe(host as never, choice, session as never)).toMatchObject({ source: "default", model: neon });
  expect(resolved(choice, session)).toMatchObject({ source: "default", model: neon });
});

test("an idle root returns to its default when capacity opens without another prompt", async () => {
  const { host, file, session, switched, moved } = await root();
  const aligned = alignment(host as never, file, moved.reject, () => {});
  vi.useFakeTimers();
  try {
    const choice = replace(undefined, neon, crypto.randomUUID());
    await cap(neon.providerID);
    aligned.start();
    vi.advanceTimersByTime(0);
    await aligned.idle(session.id);
    expect(switched).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    await writeProviderCache(neon.providerID, {
      fetchedAt: Date.now(),
      usage: { id: neon.providerID, label: "Neon", windows: [{ label: "W", usedPercent: 20 }] },
    });
    vi.advanceTimersByTime(5_000);
    await moved.promise;
    await serial(session.id, async () =>
      expect(resolved(choice, session)).toMatchObject({ source: "default", model: neon }),
    );
    expect(switched).toEqual([neon]);
  } finally {
    aligned.close();
    vi.useRealTimers();
  }
});

test("Neon's Dec 30 quota notice restarts Collab a minute after reset", async () => {
  const { api, ctx, retry, session, switched } = await harness("collab");
  session.model = neon;
  db.run(`UPDATE session_v2 SET parent_id = NULL; CREATE TABLE kv(key TEXT, value TEXT)`);
  const error = {
    type: "provider.quota",
    message:
      "agy agent gave up on gemini-4-neon: ⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 34m0s.",
  };
  const alarms: number[] = [];
  const host = {
    session: { ...ctx.session, update: async () => {} },
    experimental: {
      automation: {
        create: async ({ trigger }: { trigger: { at: string } }) => {
          alarms.push(Date.parse(trigger.at));
          return { id: "aut_reset" };
        },
      },
    },
  };
  expect(await Effect.runPromise(retry(2, error))).toEqual({ retry: false });
  expect(switched).toEqual([]);
  const created = Date.now() - 10_000;
  Object.assign(session, { outcome: "failed", location: { directory: dir } });
  db.run(`UPDATE session_v2 SET time_suspended = NULL;
    INSERT INTO session_message VALUES
      ('reply','child','assistant','${JSON.stringify({ agent: "collab", model: neon, error })}',2),
      ('idle','child','idle','${JSON.stringify({ error })}',3)`);
  const park = api.settle({
    type: "session.execution.failed",
    created,
    data: { sessionID: session.id, error },
    durable: { seq: 3 },
  } as never);
  await park?.(
    timers(host as never, `${dir}/db`, (cause) => {
      throw cause;
    }),
  );
  expect(alarms).toEqual([created + 35 * 60_000]);
});

test("a switch recorded after the retried assistant still hands exhaustion back to the parent", async () => {
  const { api } = await harness();
  db.run(`
    ALTER TABLE session_v2 ADD COLUMN idle_outcome TEXT;
    ALTER TABLE session_v2 ADD COLUMN metadata TEXT;
    ALTER TABLE session_v2 ADD COLUMN time_archived INTEGER;
    ALTER TABLE session_message ADD COLUMN time_created INTEGER DEFAULT 1;
    UPDATE session_v2 SET time_suspended = NULL, idle_outcome = 'failed' WHERE id = 'child';
    INSERT INTO session_message VALUES
      ('reply','child','assistant','${JSON.stringify({ model: opus, error: quota })}',2,2),
      ('switch','child','model-switched','{}',3,3),
      ('idle','child','idle','${JSON.stringify({ error: quota })}',4,4),
      ('notice','parent','synthetic','{}',1,5);
  `);
  const messages = [
    {
      id: "notice",
      role: "user",
      metadata: { source: "subagent", state: "error", childID: "child" },
      content: [],
    },
  ];
  await api.notify({ id: "parent", time: {} } as never, { sessionID: "parent", messages } as never);
  expect(messages[0].content).toMatchObject([{ type: "text", text: expect.stringContaining("Quota stopped child") }]);
});

test("the retry rechecks review history and cannot broaden a pin", async () => {
  builder(astra, opus);
  const review = await harness("review/general");
  await Effect.runPromise(review.retry());
  expect(review.switched).toEqual([neon]);
  await Promise.all(
    [[], null, [astra.id]].map(async (fallback) => {
      const locked = await harness("review/general", fallback);
      expect(await Effect.runPromise(locked.retry())).toEqual({ retry: false });
      expect(locked.switched).toEqual([]);
    }),
  );
});

test("short limits, auth, refusals, overload, cancellations and non-primary requests keep host policy", async () => {
  const { retry, switched } = await harness();
  const unchanged = { retry: true, delay: 1000 };
  const errors = [
    { type: "provider.rate-limit", message: "slow down", retryAfterMs: 5000 },
    { ...quota, status: 401 },
    ...["refusal", "overloaded", "cancelled", "token refresh"].map((message) => ({ type: quota.type, message })),
  ];
  const cases = [...errors.map((error) => retry(2, error)), retry(2, quota, "title"), retry(2, quota, "compaction")];
  for (const result of await Promise.all(cases.map((item) => Effect.runPromise(item))))
    expect(result).toEqual(unchanged);
  expect(switched).toEqual([]);
});

test("partial inline text and split tool output stop retry, completed earlier steps do not", async () => {
  const { retry, switched } = await harness();
  db.run(`INSERT INTO session_message VALUES('a','child','assistant','{"content":[{"type":"text"}]}',2)`);
  expect(await Effect.runPromise(retry())).toEqual({ retry: false });
  db.run(`UPDATE session_message SET data = '{}' WHERE id = 'a';
    INSERT INTO session_part VALUES('a',0,'{"type":"tool"}')`);
  expect(await Effect.runPromise(retry())).toEqual({ retry: false });
  expect(switched).toEqual([]);
  db.run(`UPDATE session_message SET data = '{"time":{"completed":1}}' WHERE id = 'a'`);
  expect(await Effect.runPromise(retry())).toEqual({ retry: true, delay: 0 });
});

test.each(["stop", "steer", "manual", "pin", "policy"])(
  "%s during lookup defeats an in-flight switch",
  async (change) => {
    const { ctx, retry, session, switched } = await harness();
    ctx.model.list = async () => {
      if (change === "stop") db.run("UPDATE session_v2 SET time_suspended = NULL");
      if (change === "steer") db.run("INSERT INTO session_inbox VALUES('child')");
      if (change === "manual") session.model = { ...fable, variant: "medium" };
      if (change === "pin") session.metadata.pinned = true;
      if (change === "policy") session.metadata.laneFallback = [];
      return { data: catalog };
    };
    expect(await Effect.runPromise(retry())).toEqual({ retry: false });
    expect(switched).toEqual([]);
  },
);

test("Collab roots stop for a decision whether pinned or not", async () => {
  db.run("CREATE TABLE kv(key TEXT, value TEXT)");
  const { retry, switched, session } = await harness("collab", []);
  session.metadata.pinned = true;
  expect(await Effect.runPromise(retry())).toEqual({ retry: false });
  session.metadata.pinned = false;
  expect(await Effect.runPromise(retry())).toEqual({ retry: false });
  expect(switched).toEqual([]);
});
