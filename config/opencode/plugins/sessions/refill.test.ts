import { Database } from "bun:sqlite";
import { expect, onTestFinished, setSystemTime, test, vi } from "bun:test";
import { ok, rejects } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { refills, report } from "../openai/pool.ts";
import { answer, close } from "../question/ledger.ts";
import { service } from "../question/service.ts";
import { writeProviderCache } from "../usage/cache.ts";
import { usageProviders } from "../usage/providers.ts";
import { HOUR_MS, WEEK_MS, type UsageWindow } from "../usage/types.ts";
import { waitName } from "./park.ts";
import { closedUntil, exhausted, waiting } from "./quota.ts";
import { continuations } from "./recovery.ts";
import { namespace, stored } from "./snooze/key.ts";
import { releases } from "./unpark.ts";
import { timers } from "./wait.ts";
import { serial } from "./writes.ts";

const at = Date.parse("2026-12-31T23:00Z");
const reset = Date.parse("2027-01-06T01:39:57Z");
const refilled = Date.parse("2027-01-08T01:12:13Z");
const now = Date.parse("2027-01-01T01:15Z");
const astra = { providerID: "openai", id: "gpt-6.3-astra", variant: "xhigh" };
const offer = { id: "qst_astra1234", model: "Astra", open: ["claude-opus-5-6"] };
const sessionID = "ses_astra1234";
const fail = (error: unknown): never => {
  throw error;
};
const input = { id: "msg_ask", quota: "msg_reply", reset, offer };
const park = {
  at,
  by: sessionID,
  resume: true,
  why: "Astra reached its usage limit",
  next: "Check what already ran before continuing the approved work. Do not repeat finished tool calls",
  wake: { kind: "wait", timer: "aut_old", at: reset + 60_000, lapses: 0 },
};

function week(end = refilled): UsageWindow {
  return { label: "W", period: WEEK_MS, usedPercent: 0, resetAt: new Date(end).toISOString() };
}

function sample(windows = [week()], sampledAt = now, id = "openai") {
  return writeProviderCache(id, {
    fetchedAt: Date.now(),
    account: process.env.XDG_CACHE_HOME,
    usage: { id, label: id, windows, codex: { sampledAt, blocked: false, extra: [] } },
  });
}

const logins = Reflect.get(globalThis, Symbol.for("opencode.openai.logins")) as Map<string, unknown>;

function database() {
  setSystemTime(now);
  logins.clear();
  const directory = mkdtempSync(join(tmpdir(), "astra-wait-"));
  const file = join(directory, "db");
  const cache = process.env.XDG_CACHE_HOME;
  const state = process.env.XDG_STATE_HOME;
  process.env.XDG_CACHE_HOME = process.env.XDG_STATE_HOME = directory;
  const db = new Database(file);
  onTestFinished(() => {
    setSystemTime();
    db.close();
    if (cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
    if (state === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = state;
    rmSync(directory, { recursive: true, force: true });
  });
  db.run(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, directory TEXT, workspace_id TEXT,
      title TEXT, time_suspended INTEGER, time_idle INTEGER, time_busy INTEGER, idle_outcome TEXT, metadata TEXT);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER);
    CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, data TEXT);
    CREATE TABLE session_inbox(id TEXT, session_id TEXT, type TEXT, payload TEXT, enqueued_seq INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE automation(id TEXT PRIMARY KEY, session_id TEXT, name TEXT, action TEXT);
  `);
  db.run("INSERT INTO automation VALUES('aut_old',NULL,?,?)", [
    waitName,
    JSON.stringify({ to: { session: sessionID } }),
  ]);
  return { db, file, directory };
}

function fixture(log: (error: unknown) => void = fail) {
  const { db, file, directory } = database();
  const session = {
    id: sessionID,
    agent: "collab",
    model: astra,
    outcome: "failed",
    location: { directory },
    time: { created: at - 1000, busy: at - 500, idle: at - 1 },
    metadata: { pinned: true, park, waitInput: input } as Record<string, unknown>,
  };
  db.run(
    `INSERT INTO session_v2 (id, directory, time_idle, time_busy, idle_outcome, metadata)
    VALUES(?,?,?,?,?,?)`,
    [sessionID, directory, session.time.idle, session.time.busy, session.outcome, JSON.stringify(session.metadata)],
  );
  const error = { type: "provider.quota", message: "Usage limit" };
  const tool = { type: "tool", name: "shell", state: { status: "completed", input: { command: "already ran" } } };
  const add = db.query("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
  add.run(input.id, sessionID, "user", "{}", 1, at - 500);
  add.run(
    input.quota,
    sessionID,
    "assistant",
    JSON.stringify({ agent: "collab", model: astra, error, content: [tool] }),
    2,
    at - 200,
  );
  add.run("msg_idle", sessionID, "idle", JSON.stringify({ outcome: "failed", error }), 3, at - 1);
  const get = async () => structuredClone(session);
  const update = async ({ metadata }: { metadata: Record<string, unknown> }) => {
    db.run("UPDATE session_v2 SET metadata=?", [JSON.stringify(metadata)]);
    session.metadata = metadata;
  };
  const prefix = namespace("question");
  const storage = {
    get: async (key: string) => {
      const row = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?").get(prefix + key);
      return row ? JSON.parse(row.value) : undefined;
    },
    set: async (key: string, value: unknown) =>
      void db.run("INSERT OR REPLACE INTO kv VALUES (?,?)", [prefix + key, JSON.stringify(value)]),
  };
  const cards = service(
    { get, storage } as never,
    file,
    async () => {},
    (_, cause) => fail(cause),
  );
  onTestFinished(cards.stop);
  const wakes: { text: string; resume: boolean }[] = [];
  const removed: string[] = [];
  const host = {
    location: session.location,
    session: { get, update, synthetic: async (wake: (typeof wakes)[number]) => void wakes.push(wake) },
    experimental: {
      automation: {
        delete: async ({ automationID }: { automationID: string }) => {
          removed.push(automationID);
          db.run("DELETE FROM automation WHERE id=?", [automationID]);
        },
      },
    },
    rpc: () => ({ quota: (call: { sessionID: string; id: string }) => cards.quota(call.sessionID, call.id) }),
  };
  const ctx: Plugin.Context = host as never;
  const parking = timers(ctx, file, log);
  const unparks = releases(ctx, file, parking, log);
  const load = () => {
    const restarts = continuations(ctx, file, { parking, unparks }, log);
    onTestFinished(restarts.close);
    return restarts;
  };
  return { cards, wakes, removed, host, session, load, db, unparks, directory };
}

test("reload recovers a pinned Astra wait before Jan 5 and retires only its alarm and unanswered card", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const first = h.load();
  const second = h.load();
  first.close();
  await second.adopt();
  expect(h.wakes).toHaveLength(1);
  expect(h.wakes[0]).toMatchObject({ resume: true, text: expect.stringContaining("already ran") });
  expect(h.wakes[0].text).toContain("no approval");
  expect(h.session.model).toEqual(astra);
  expect(h.session.metadata).toEqual({ pinned: true });
  expect(h.removed).toEqual(["aut_old"]);
  expect((await h.cards.book.load(offer.id))?.state).toBe("closed");
});

const hourly = { label: "H", period: 5 * HOUR_MS, usedPercent: 5, resetAt: new Date(now + HOUR_MS).toISOString() };

test.each([
  { why: "unknown", windows: [] },
  { why: "hourly alone", windows: [hourly] },
  { why: "earlier weekly period", windows: [week(at + WEEK_MS - 10_000)] },
  { why: "unchanged", windows: [week(reset)] },
  { why: "stale", sampled: now - 120_000 },
  { why: "future", sampled: now + 1000 },
  { why: "before failure", windows: [week(at + WEEK_MS + 1)], sampled: at, since: at + 1 },
  { why: "missing percentage", windows: [week(), { ...hourly, usedPercent: undefined }] },
  { why: "spent hourly", windows: [week(), { ...hourly, usedPercent: 100 }] },
  { why: "Trend guard", windows: [{ ...week(), usedPercent: 99 }], id: "openai-trend" },
  { why: "short alarm with no evidence of an hourly refill", alarm: now + HOUR_MS },
])("an Astra wait stays scheduled with $why data", async ({ windows, sampled, id, since, alarm }) => {
  database();
  if (since) setSystemTime(since);
  await sample(windows && [...windows], sampled, id);
  expect((await refills())(at, alarm ?? reset)).toBeUndefined();
});

test("a later guard failure invalidates the cache even after the evidence read", async () => {
  const h = fixture();
  await sample();
  const proof = await refills();
  expect(proof(at, reset)).toBe(now);
  setSystemTime(now + 1);
  report(usageProviders.openai, { account: h.directory, access: "" }, { note: "unavailable", sampledAt: now + 1 });
  expect(proof(at, reset)).toBeUndefined();
});

test("a later quota error wins over an earlier refill", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  exhausted(astra, now - 1000, reset);
  await h.load().adopt();
  expect(h.removed).toEqual([]);
  expect(h.wakes).toEqual([]);
});

test("a late rejection cannot outlast confirmed room, or let the new week rescue a later failure", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  const late = Date.parse("2027-01-01T01:12:40Z");
  exhausted(astra, late, reset);
  await sample();
  expect((await refills())(late, reset)).toBeUndefined();
  await h.load().adopt();
  expect(h.wakes).toHaveLength(1);
});

test("switching with an unknown reset protects Astra for ten minutes unless room is confirmed", async () => {
  const h = fixture();
  h.session.metadata = {
    park: { ...park, wake: { kind: "wait", lapses: 0 } },
    waitInput: { id: input.id, quota: input.quota },
  };
  h.session.model = { providerID: "claude", id: "claude-opus-5-6", variant: "xhigh" };
  await h.load().resume(sessionID);
  expect(h.wakes).toHaveLength(1);
  expect(closedUntil(astra)).toBe(now + 600_000);
  setSystemTime(now + 120_000);
  expect(closedUntil(astra, 0, Date.now())).toBeUndefined();
});

test("a rolling seven days left cannot restart the session on every poll", async () => {
  database();
  const checks = [];
  for (let i = 0; i < 4; i++) {
    const t = now + i * 61_000;
    setSystemTime(t);
    await sample([week(t + WEEK_MS - 1000)], t, "openai-trend");
    checks.push((await refills())(at, reset));
  }
  expect(checks.every((result) => result === undefined)).toBe(true);
});

test("one second of live header jitter still identifies the week, a different window does not", async () => {
  const { directory } = database();
  await sample();
  const proof = await refills();
  const live = (delta: number) => {
    const sampledAt = now + delta;
    setSystemTime(sampledAt);
    report(
      usageProviders.openai,
      { account: directory, access: "" },
      {
        sampledAt,
        windows: [week(refilled + delta)],
        primary: true,
        usable: true,
        codex: { sampledAt, extra: [], blocked: false },
        count: 0,
        headers: new Headers(),
      },
    );
  };
  live(1000);
  expect(proof(at, reset)).toBeDefined();
  live(2000);
  expect(proof(at, reset)).toBeUndefined();
});

test.each(["save", "delete"])("a picker change during %s continues once on the chosen model", async (when) => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const chosen = { providerID: "claude", id: "claude-opus-5-6", variant: "xhigh" };
  const remove = h.host.experimental.automation.delete;
  const save = h.host.session.update;
  h.host.session.update = async (request) => {
    if (when === "save" && request.metadata.parkWake) h.session.model = chosen;
    await save(request);
  };
  h.host.experimental.automation.delete = async (request) => {
    await remove(request);
    if (when === "delete") h.session.model = chosen;
  };
  const r = h.load();
  await r.adopt();
  await r.resume(sessionID);
  expect(h.session.model).toEqual(chosen);
  expect(h.wakes).toHaveLength(1);
  expect(h.wakes[0].text).toContain("already ran");
});

test.each(["adopted", "new"])(
  "a refresh in another directory wakes a %s automatic wait once across copies",
  async (kind) => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const h = fixture();
    const { offer: _, ...waitInput } = input;
    await h.host.session.update({ metadata: kind === "adopted" ? { park, waitInput } : {} });
    h.host.location = { directory: "/elsewhere" };
    const a = h.load();
    const b = h.load();
    await Promise.all([a.adopt(), b.adopt()]);
    expect(h.wakes).toHaveLength(0);
    if (kind === "new") {
      await h.host.session.update({ metadata: { park, waitInput } });
      a.refill.track(sessionID, { park, waitInput });
    }
    const sent = Promise.withResolvers<void>();
    const synthetic = h.host.session.synthetic;
    h.host.session.synthetic = async (wake) => {
      await synthetic(wake);
      sent.resolve();
    };
    await sample();
    for (const copy of [a, b, a, b]) copy.refill.refresh();
    vi.advanceTimersByTime(1000);
    await sent.promise;
    await serial(sessionID, async () => expect(h.wakes).toHaveLength(1));
    expect(h.removed).toEqual(["aut_old"]);
  },
);

const actor = { by: "user", via: "phone" } as const;

test.each(["Wait", "Dismiss", "Reply", "Switch"])(
  "a %s during a session lookup wins over the reset",
  async (decision) => {
    const h = fixture();
    await h.cards.quota(sessionID, offer.id);
    await sample();
    const reading = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const get = h.host.session.get;
    h.host.session.get = async () => {
      reading.resolve();
      await proceed.promise;
      return get();
    };
    const recovery = h.load().refill.adopt();
    await reading.promise;
    const settled = await h.cards.settle(offer.id, (q) => {
      if (decision === "Dismiss") return close(q, actor);
      if (decision === "Reply") return answer(q, actor, { text: "Later" });
      return answer(q, actor, { choices: [q.options[decision === "Wait" ? 1 : 0].label] });
    });
    expect(settled).toHaveProperty("changed", true);
    proceed.resolve();
    await recovery;
    expect(h.wakes).toHaveLength(0);
    expect(h.removed).toEqual([]);
    expect(h.session.metadata.park).toEqual(park);
  },
);

test("an answer cannot claim success after the durable release wins the card lock", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const saving = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const update = h.host.session.update;
  h.host.session.update = async (change) => {
    saving.resolve();
    await proceed.promise;
    return update(change);
  };
  const recovery = h.load().refill.adopt();
  await saving.promise;
  const result = h.cards.settle(offer.id, (q) => close(q, actor));
  proceed.resolve();
  await recovery;
  expect(await result).toEqual({ gone: true });
  expect(h.wakes).toHaveLength(1);
});

test.each(["stop", "hold", "snooze", "inbox", "delivered", "child", "park", "model", "failed refill"])(
  "%s defeats a refill",
  async (change) => {
    const h = fixture();
    await h.cards.quota(sessionID, offer.id);
    await sample();
    const meta = h.session.metadata;
    if (change === "stop") meta.workflowStop = { by: sessionID, at, seq: 3, form: "stop", queued: [] };
    if (change === "hold") meta.parkHold = { by: sessionID, seq: 3 };
    if (change === "snooze") {
      const group = {
        id: "group",
        owner: sessionID,
        phase: "active",
        since: at,
        why: "wait",
        wake: { kind: "manual" },
        members: [{ id: sessionID, rev: "one", binding: "one" }],
      };
      h.db.run("INSERT INTO kv VALUES(?,?)", [
        stored,
        JSON.stringify({ version: 1, groups: [group], returns: [], receipts: [], checkpoint: 0, wake: 0 }),
      ]);
    }
    if (change === "inbox") h.db.run("INSERT INTO session_inbox VALUES('msg_new',?,'user','{}',4)", [sessionID]);
    if (change === "delivered")
      h.db.run("INSERT INTO session_message VALUES('msg_new',?,'user','{}',4,?)", [sessionID, now]);
    if (change === "child")
      h.db.run("INSERT INTO session_v2(id,parent_id,time_suspended) VALUES('ses_child',?,?)", [sessionID, now]);
    if (change === "park") meta.park = { ...park, wake: { kind: "manual" } };
    if (change === "model") h.session.model = { ...astra, id: "another" };
    if (change === "failed refill")
      h.db.run("UPDATE session_message SET type='synthetic',data=? WHERE id=?", [
        JSON.stringify({ metadata: { source: "park", state: "released", refill: true } }),
        input.id,
      ]);
    await h.host.session.update({ metadata: meta });
    await h.load().refill.adopt();
    expect(h.wakes).toHaveLength(0);
    expect(h.removed).toEqual([]);
  },
);

test("new input while the old alarm is being removed beats the durable wake", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  h.host.experimental.automation.delete = async () => {
    h.db.run("INSERT INTO session_inbox VALUES('msg_new',?,'user','{}',4)", [sessionID]);
  };
  await h.load().adopt();
  expect(h.wakes).toHaveLength(0);
  expect(h.session.metadata.parkWake).toBeUndefined();
});

test("a lost wake receipt does not redeliver the release on reload", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const synthetic = h.host.session.synthetic;
  h.host.session.synthetic = async (wake) => {
    await synthetic(wake);
    h.db.run("INSERT INTO session_inbox VALUES('msg_wake',?,'synthetic',?,4)", [sessionID, JSON.stringify(wake)]);
    throw new Error("lost receipt");
  };
  const original = h.load();
  await rejects(original.adopt(), /lost receipt/);
  expect(h.session.metadata.parkWake).toBeDefined();
  original.close();
  await Promise.all([h.load().adopt(), h.unparks.adopt()]);
  expect(h.wakes).toHaveLength(1);
  expect(h.removed).toEqual(["aut_old"]);
  expect(h.session.metadata.parkWake).toBeUndefined();
});

test("a failed release write leaves the scheduled wait and its offer intact for retry", async () => {
  const h = fixture();
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const update = h.host.session.update;
  h.host.session.update = async () => fail(new Error("save failed"));
  const original = h.load();
  await rejects(original.adopt(), /save failed/);
  expect(h.session.metadata.park).toEqual(park);
  expect((await h.cards.book.load(offer.id))?.state).toBe("open");
  expect(h.removed).toEqual([]);
  original.close();
  h.host.session.update = update;
  await h.load().adopt();
  expect(h.wakes).toHaveLength(1);
});

test.each(["lost receipt", "busy alarm"])(
  "after %s a distinct quota failure keeps its new alarm and card",
  async (cause) => {
    const h = fixture();
    await h.cards.quota(sessionID, offer.id);
    await sample();
    const automation = h.host.experimental.automation;
    const remove = automation.delete;
    const synthetic = h.host.session.synthetic;
    if (cause === "busy alarm") automation.delete = async () => fail(new Error(cause));
    else
      h.host.session.synthetic = async (wake) => {
        await synthetic(wake);
        throw new Error(cause);
      };
    const first = h.load();
    await rejects(first.adopt(), { message: cause });
    first.close();
    expect(h.session.metadata.parkWake).toBeDefined();
    automation.delete = remove;
    h.host.session.synthetic = synthetic;
    Object.assign(automation, {
      create: async () => {
        h.db.run("INSERT INTO automation VALUES('aut_new',NULL,?,?)", [
          waitName,
          JSON.stringify({ to: { session: sessionID } }),
        ]);
        return { id: "aut_new" };
      },
    });
    Object.assign(h.host, {
      model: { list: async () => ({ data: [{ ...astra, variants: [{ id: "xhigh" }], status: "active" }] }) },
    });
    const later = now + 5000;
    setSystemTime(later);
    await sample([{ ...week(), usedPercent: 100 }], later);
    await writeProviderCache("openai-trend", { account: null });
    h.session.time.busy = now + 100;
    h.session.time.idle = later;
    h.db.run("UPDATE session_v2 SET time_busy=?,time_idle=?", [h.session.time.busy, later]);
    h.db.run("INSERT INTO session_message VALUES('msg_next',?,?,?,4,?)", [
      sessionID,
      h.wakes.length ? "synthetic" : "user",
      JSON.stringify(h.wakes[0] ?? {}),
      now + 100,
    ]);
    h.db.run(
      `INSERT INTO session_message SELECT id||'_new',session_id,type,data,seq+3,? FROM session_message WHERE seq IN (2,3)`,
      [later],
    );
    await h.load().adopt();
    const wait = waiting(h.session);
    expect(wait?.input.quota).toBe("msg_reply_new");
    expect(wait?.park.wake).toMatchObject({ timer: "aut_new" });
    expect(h.session.metadata.parkWake).toBeUndefined();
    expect(h.removed).toEqual(["aut_old"]);
    expect((await h.cards.book.load(offer.id))?.state).toBe("closed");
    ok(wait?.input.offer);
    expect((await h.cards.book.load(wait.input.offer.id))?.state).toBe("open");
    expect(h.wakes).toHaveLength(cause === "busy alarm" ? 0 : 1);
  },
);

test.each(["alarm", "card", "wake"])("a busy %s leaves one durable release, not a new quota wait", async (busy) => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const errors: unknown[] = [];
  const h = fixture((error) => errors.push(error));
  const recent = now - 4 * 60_000;
  h.session.time.idle = recent - 1;
  h.db.run("UPDATE session_v2 SET time_idle=?", [recent - 1]);
  h.db.run("UPDATE session_message SET time_created=? WHERE type='idle'", [recent - 1]);
  await h.host.session.update({ metadata: { park: { ...park, at: recent }, waitInput: input } });
  await h.cards.quota(sessionID, offer.id);
  await sample();
  const block = async (): Promise<never> => fail(new Error("busy"));
  const {
    rpc,
    experimental: { automation },
    session,
  } = h.host;
  const remove = automation.delete;
  const synthetic = session.synthetic;
  if (busy === "alarm") automation.delete = block;
  if (busy === "card") h.host.rpc = () => (h.session.metadata.park ? rpc() : { quota: block });
  if (busy === "wake") session.synthetic = block;
  const first = h.load();
  await first.adopt();
  expect(errors.map(String)).toEqual(["Error: busy"]);
  expect(h.session.metadata.parkWake).toBeDefined();
  expect(h.session.metadata.park).toBeUndefined();
  expect(h.wakes).toHaveLength(0);
  automation.delete = remove;
  h.host.rpc = rpc;
  session.synthetic = synthetic;
  if (busy === "alarm") {
    first.refill.refresh();
    vi.advanceTimersByTime(1000);
    await serial(sessionID, async () => expect(h.wakes).toHaveLength(0));
    setSystemTime(now + 61_000);
    first.refill.refresh();
    vi.advanceTimersByTime(1000);
    await serial(sessionID, async () => {});
  } else {
    first.close();
    await Promise.all([h.load().adopt(), h.unparks.adopt()]);
  }
  expect(h.wakes).toHaveLength(1);
  expect(h.removed).toEqual(["aut_old"]);
  expect((await h.cards.book.load(offer.id))?.state).toBe("closed");
  expect(h.session.metadata.parkWake).toBeUndefined();
  expect(errors).toHaveLength(1);
});
