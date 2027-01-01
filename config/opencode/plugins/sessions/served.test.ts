import { Session } from "@opencode/schema/session";
import { Database } from "bun:sqlite";
import { expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { Effect, Exit, Scope, Stream } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Credentials } from "../anthropic/credentials.ts";
import anthropic from "../anthropic/index.ts";
import * as pool from "../anthropic/pool.ts";
import guard from "../openai/index.ts";
import { writeProviderCache } from "../usage/cache.ts";
import { replace } from "./choices.ts";
import { accounts, serving } from "./served.ts";
import { namespace } from "./snooze/key.ts";

const sessionID = "ses_orchard";
const astra = { providerID: "openai", id: "gpt-6.3-astra" };
const at = Date.parse("2026-12-31T12:00Z");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "served-"));
  const file = join(dir, "db");
  const db = new Database(file);
  const { XDG_CACHE_HOME, XDG_STATE_HOME } = process.env;
  process.env.XDG_CACHE_HOME = process.env.XDG_STATE_HOME = dir;
  setSystemTime(at);
  onTestFinished(() => {
    setSystemTime();
    if (XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = XDG_CACHE_HOME;
    if (XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = XDG_STATE_HOME;
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.run(
    "CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, model TEXT); CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT)",
  );
  db.run("INSERT INTO session_v2 VALUES(?, NULL, ?)", [sessionID, JSON.stringify(astra)]);
  const save = (plugin: string) => (key: string, value: unknown) => {
    db.run("INSERT OR REPLACE INTO kv VALUES(?, ?)", [namespace(plugin) + key, JSON.stringify(value)]);
  };
  const select = (model: typeof astra) => db.run("UPDATE session_v2 SET model = ?", [JSON.stringify(model)]);
  const cards = () => accounts(file, [sessionID, "ses_missing"]);
  return { db, save, dir, select, cards };
}

const stream = (type: string) =>
  new Response(`data: ${JSON.stringify({ type })}\n\n`, { headers: { "content-type": "text/event-stream" } });

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a pinned OpenAI reply refreshes its serving card even after a round trip through Claude", async () => {
  const { db, dir, save, select, cards } = fixture();
  replace(undefined, astra, crypto.randomUUID(), "openai-cogikyo");
  const cache = (id: string, account: string) =>
    writeProviderCache(id, {
      fetchedAt: at,
      account,
      usage: { id, label: id, windows: [{ label: "W", usedPercent: 26 }] },
    });
  await Promise.all([cache("openai", dir), cache("openai-trend", dir + "-other")]);
  const connection = { type: "credential", id: dir, method: "oauth", label: "OpenAI [Cogikyo]" };
  const other = { ...connection, id: dir + "-other", label: "OpenAI [Trend]" };
  const login = ({ id }: typeof connection) =>
    Effect.succeed({ type: "oauth", methodID: "chatgpt-browser", metadata: { accountID: id }, access: "fixture" });
  const session = { id: sessionID, agent: "collab", time: {}, model: astra };
  let request!: (event: { response?: Response }) => Effect.Effect<void>;
  const ctx = {
    app: { channel: "dev" },
    integration: {
      get: () => Effect.succeed({ data: { connections: [other, connection] } }),
      connection: { active: () => Effect.succeed(other), resolve: login },
    },
    provider: { transform: () => Effect.void },
    model: { transform: () => Effect.void },
    rpc: { register: () => Effect.void },
    event: { subscribe: () => Stream.empty },
    storage: { set: (key: string, value: unknown) => Effect.sync(() => save(guard.id)(key, value)) },
    session: {
      get: () => Effect.succeed(session),
      hook: (name: string, fn: typeof request) => {
        if (name === "http.request") request = fn;
        return Effect.void;
      },
    },
  };
  const scope = Effect.runSync(Scope.make());
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  await Effect.runPromise(guard.effect(ctx as never).pipe(Effect.provideService(Scope.Scope, scope)));
  using mock = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const reply = async (kind = "primary", type = "response.completed") => {
    mock.mockResolvedValueOnce(stream(type));
    const event = {
      sessionID,
      model: astra,
      kind,
      request: new Request("codex-guard://openai/responses"),
      response: undefined as Response | undefined,
    };
    await Effect.runPromise(request(event));
    expect(await event.response?.text()).toContain(type);
    await flush();
  };
  await reply();
  expect(cards()).toEqual({ [sessionID]: "openai" });
  expect(db.query("SELECT key FROM kv").all()).toEqual([{ key: namespace("openai-guard") + `served/${sessionID}` }]);
  const claude = { providerID: "anthropic-personal", id: "claude-opus-5-5" };
  select(claude);
  expect(cards()).toEqual({});
  save("anthropic")(`served/${sessionID}`, { providerID: claude.providerID, account: "anthropic", at: at + 1 });
  expect(cards()).toEqual({ [sessionID]: "anthropic" });
  setSystemTime(at + 2);
  select(astra);
  await reply("title");
  await reply("primary", "response.failed");
  expect(cards()).toEqual({});
  await reply();
  expect(cards()).toEqual({ [sessionID]: "openai" });
  mock.mockResolvedValueOnce(Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 }));
  await reply();
  expect(cards()).toEqual({ [sessionID]: "openai-trend" });
  expect(db.query("SELECT key FROM kv WHERE key LIKE '%:account/%'").all()).toEqual([]);
  save(guard.id)(`served/${sessionID}`, { providerID: astra.providerID, account: "openai-cogikyo", at: at + 3 });
  expect(cards()).toEqual({});
});

test("Claude records the final account on message_stop, whether or not it saved the switch", async () => {
  const { save, select, cards } = fixture();
  const version = process.env.ANTHROPIC_CLI_VERSION;
  process.env.ANTHROPIC_CLI_VERSION = "1.0.0";
  onTestFinished(() => {
    if (version === undefined) delete process.env.ANTHROPIC_CLI_VERSION;
    else process.env.ANTHROPIC_CLI_VERSION = version;
  });
  using listen = spyOn(Credentials.prototype, "listen");
  listen.mockReturnValue(() => {});
  using get = spyOn(Credentials.prototype, "get");
  get.mockResolvedValue({
    accessToken: "fixture",
    refreshToken: "",
    expiresAt: at + 60000,
  });
  using survey = spyOn(pool, "survey");
  const session = { model: { providerID: "anthropic-personal", id: "claude-opus-5-5" } };
  select(session.model);
  type Hook = (event: { request: Request; response: Response }) => Promise<void>;
  const hooks = new Map<string, Hook>();
  const ctx = {
    storage: { get: async () => undefined, set: async (key: string, value: unknown) => save(anthropic.id)(key, value) },
    event: { async *subscribe() {} },
    session: {
      get: async () => session,
      switchModel: async ({ model }: typeof session) => {
        session.model = model;
        select(model);
      },
      hook: async (name: string, fn: Hook, opts?: { providerID: string }) =>
        hooks.set(`${opts?.providerID}/${name}`, fn),
    },
  };
  const close = await Effect.runPromise(Effect.promise(async () => anthropic.setup(ctx as never)));
  onTestFinished(async () => {
    await close?.();
  });
  const reply = async (id: string, type: string) => {
    survey.mockResolvedValueOnce([{ id, inactive: false, known: false, capped: [], weekly: Infinity }]);
    const model = session.model;
    const event = {
      sessionID,
      model,
      kind: "primary",
      request: new Request("https://example.com/v1/messages"),
      response: stream(type),
    };
    await hooks.get(`${model.providerID}/http.request`)!(event);
    await hooks.get(`${model.providerID}/http.response`)!(event);
    expect(await event.response.text()).toContain(type);
    await flush();
  };
  await reply("anthropic-cullyn", "message_stop");
  expect(session.model.providerID).toBe("anthropic-cullyn");
  expect(cards()).toEqual({ [sessionID]: "anthropic-cullyn" });
  await reply("anthropic", "error");
  expect(cards()).toEqual({ [sessionID]: "anthropic-cullyn" });
  await reply("anthropic", "message_stop");
  expect(session.model.providerID).toBe("anthropic-cullyn");
  expect(cards()).toEqual({ [sessionID]: "anthropic" });
});

test("deletion wins over a blocked write and late acceptance; storage errors stay off the reply path", async () => {
  const gate = Promise.withResolvers<void>();
  const turn = { sessionID: Session.ID.make(sessionID), model: astra, kind: "primary" };
  const changes: string[] = [];
  let child = true;
  let failing = true;
  let deleted = false;
  let warnings = 0;
  const served = serving(
    {
      session: async () => {
        if (deleted) throw new Error("not found");
        return child ? { parentID: "ses_parent" } : {};
      },
      set: async () => {
        if (failing) throw new Error("write failed");
        await gate.promise;
        changes.push("saved");
      },
      remove: async () => {
        changes.push("removed");
      },
    },
    () => warnings++,
  );
  served.accept(turn, "openai-trend");
  await flush();
  expect(warnings).toBe(0);
  child = false;
  served.accept(turn, "openai-trend");
  await flush();
  expect(warnings).toBe(1);
  failing = false;
  expect(served.accept(turn, "openai")).toBeUndefined();
  await flush();
  expect(changes).toEqual([]);
  deleted = true;
  served.forget(sessionID);
  served.accept(turn, "openai-trend");
  gate.resolve();
  await flush();
  expect(changes).toEqual(["saved", "removed"]);
  expect(warnings).toBe(2);
});
