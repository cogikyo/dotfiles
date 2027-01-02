import type { Plugin } from "@opencode/plugin";
import { Database } from "bun:sqlite";
import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { DateTime, Schema } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alternatives, policy, type Ref } from "../lanes/pick.ts";
import { forRequest, release } from "../openai/preference.ts";
import { alignment, starting } from "./align.ts";
import * as choices from "./choices.ts";
import { enter } from "./locations.ts";
import {
  followDefault,
  orchestratorDefault,
  roleDefaults,
  select,
  setModel,
  setOrchestratorDefault,
  setRoleDefaults,
} from "./model.ts";
import { picks } from "./picks.ts";
import { waiting } from "./quota.ts";
import { Effective, propose, type Role } from "./roles.ts";
import { SetDefaults } from "./rpc.ts";
import { assign, observe as read } from "./switches.ts";

const astra = { providerID: "openai", id: "gpt-6.3-astra", variant: "xhigh" };
const neon = { providerID: "agy", id: "gemini-4-neon", variant: "xhigh" };
const opus = { providerID: "anthropic-personal", id: "claude-opus-5-6", variant: "xhigh" };
const trend = { ...opus, providerID: "anthropic" };
const pooled = { ...opus, providerID: "claude" };
const grok = { providerID: "xai", id: "grok-4.7", variant: "high" };
const catalog = [astra, neon, opus, grok].map(({ providerID, id, variant }) => ({
  providerID,
  id,
  name: id,
  variants: [{ id: variant }],
  status: "active",
  time: { released: 0 },
}));

const context = { error: (type: string) => ({ type }) } as never;
const input = ({ providerID, id, variant }: Ref) => ({ providerID, modelID: id, variant });
const logins = Reflect.get(globalThis, Symbol.for("opencode.openai.logins")) as Map<string, unknown>;

function fixture() {
  logins.clear();
  const dir = mkdtempSync(join(tmpdir(), "role-defaults-"));
  const file = join(dir, "db");
  const db = new Database(file);
  const env = { OPENCODE_DB: file, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir };
  const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const id = "ses_garden";
  const session = {
    id,
    agent: "collab",
    model: astra as Ref,
    time: { created: 1, busy: 2, idle: 3 },
    location: { directory: dir },
    metadata: {} as Record<string, unknown>,
  };
  const role = (kind: Role) => {
    session.metadata.sessionRole = propose(id, kind, "Garden");
  };
  db.run(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, agent TEXT, title TEXT, parent_id TEXT, fork_session_id TEXT,
    metadata TEXT, model TEXT, directory TEXT, workspace_id TEXT, time_archived INTEGER, time_created INTEGER,
    time_busy INTEGER, time_idle INTEGER, time_updated INTEGER);
    CREATE TABLE session_message(session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session_message VALUES ('ses_garden', 0, 'user', 1, '{}')`);
  const sync = () =>
    db.run(
      `INSERT OR REPLACE INTO session_v2
    (id, agent, model, directory, metadata, time_created, time_busy, time_idle) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        session.agent,
        JSON.stringify(session.model),
        dir,
        JSON.stringify(session.metadata),
        session.time.created,
        session.time.busy,
        session.time.idle,
      ],
    );
  sync();
  setSystemTime(10);
  onTestFinished(() => {
    aligned.close();
    release(id);
    setSystemTime();
    db.close();
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true });
  });
  const generation = crypto.randomUUID();
  const folder = crypto.randomUUID();
  const { storage } = choices;
  const global = storage.file("global.json");
  const local = storage.file(folder, `${id}.json`);
  const legacy = { model: astra, openai: "openai-trend", revision: generation, picks: folder, selectedAt: 4 };
  storage.write(global, legacy);
  let seq = 0;
  const change = (model: Ref) => {
    db.run("INSERT INTO session_message VALUES (?, ?, 'model-switched', ?, ?)", [
      id,
      ++seq,
      Date.now(),
      JSON.stringify({ model, previous: session.model }),
    ]);
    session.model = model;
    sync();
  };
  const ctx = {
    location: session.location,
    app: { channel: "dev" },
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: { model: Ref }) => change(model),
    },
    agent: { get: async () => ({ data: { model: opus } }) },
    model: { list: async () => ({ data: catalog }) },
  } as unknown as Plugin.Context;
  enter(ctx, "collab");
  const aligned = alignment(
    ctx,
    file,
    (cause) => {
      throw cause;
    },
    () => {},
  );
  const apply = async (edit: typeof SetDefaults.Type) => {
    const result = await setRoleDefaults(ctx, aligned, edit, context);
    await aligned.sweep();
    return result;
  };
  const lab = (model: Ref, expectedRevision?: string) =>
    setModel(ctx, file, aligned, { sessionID: id, ...input(model), expectedRevision }, context);
  const follow = (expectedRevision: string, revision = crypto.randomUUID()) =>
    followDefault(ctx, file, aligned, { sessionID: id, expectedRevision, revision }, context);
  const observe = () => read(ctx, choices.current()!, session as never);
  const agent = (model: Ref, caller = id) => select(ctx, id, () => ({ ref: model }), { caller });
  const request = () =>
    forRequest(
      "dev",
      {
        ...session,
        time: {
          created: DateTime.makeUnsafe(1),
          busy: DateTime.makeUnsafe(session.time.busy),
          idle: DateTime.makeUnsafe(session.time.idle),
        },
      } as never,
      "collab",
    );
  return {
    session,
    id,
    ctx,
    role,
    observe,
    agent,
    change,
    request,
    local,
    global,
    legacy,
    file,
    db,
    aligned,
    apply,
    lab,
    follow,
    sync,
  };
}

test("a recorded pick survives another Apply, reassignment and a fresh read", async () => {
  const h = fixture();
  const pick = { revision: crypto.randomUUID(), model: neon, selectedAt: 6 };
  choices.storage.write(h.local, { seen: -1, pick });
  expect(await h.observe()).toMatchObject(pick);
  choices.replace(choices.current(), opus, crypto.randomUUID());
  h.role("owner");
  expect(await h.observe()).toMatchObject({ ...pick, source: "pin", role: "owner" });
});

test("an unread user switch to the new default is still a pin, even against the agent in that session", async () => {
  const h = fixture();
  h.change(neon);
  choices.replace(choices.current(), neon, crypto.randomUUID());
  const refusals = await Promise.all([h.agent(astra), h.agent(astra, "ses_other")]);
  for (const result of refusals)
    expect(result).toMatchObject({ reason: "stale", text: expect.stringContaining("Lab") });
  expect(h.session.model).toEqual(neon);
});

test("only the next matching move belongs to the plugin after a crash", async () => {
  const h = fixture();
  choices.storage.write(h.local, { seen: -1, moving: { after: -1, from: astra, to: neon } });
  h.change(grok);
  h.change(neon);
  expect(await h.observe()).toMatchObject({ model: neon, source: "pin" });
});

test.each([
  { from: opus, after: -1 },
  { from: astra, after: 9 },
])("a marker with the wrong source or position doesn't consume a terminal switch: %j", async (marker) => {
  const h = fixture();
  choices.storage.write(h.local, { seen: -1, moving: { ...marker, to: neon } });
  h.change(neon);
  expect(await h.observe()).toMatchObject({ source: "pin", model: neon });
});

test("loading and reading a legacy default leave the global file and picks folder untouched", async () => {
  const h = fixture();
  const global = readFileSync(h.global, "utf8");
  h.aligned.start();
  await h.aligned.sweep();
  expect(await roleDefaults(h.aligned, [h.id])).toMatchObject({ revision: h.legacy.revision });
  expect(readFileSync(h.global, "utf8")).toBe(global);
  expect(existsSync(h.local)).toBe(false);
});

test("a legacy automatic choice stays readable through quota fallback and recovery before the first edit", async () => {
  const h = fixture();
  const pick = { model: neon, standard: true, selectedAt: 0, revision: crypto.randomUUID() };
  choices.storage.write(h.local, { seen: -1, pick });
  h.session.metadata = { origin: "ses_other", prefer: "agy/gemini-4-neon#xhigh" };
  h.session.time = { created: 5, busy: 6, idle: 7 };
  h.session.model = neon;
  h.sync();
  const first = choices.saved()!;
  for (const entry of Object.values(first.roles))
    expect(entry).toEqual({ model: astra, revision: h.legacy.revision, selectedAt: 4, openai: "openai-trend" });
  const local = readFileSync(h.local, "utf8");
  await roleDefaults(h.aligned, [h.id]);
  expect(readFileSync(h.local, "utf8")).toBe(local);
  const target = await h.observe();
  expect(target).toMatchObject({ source: "temporary", model: neon, selectedAt: 0, revision: pick.revision });
  await assign(h.ctx, h.id, astra);
  expect(h.session.model).toEqual(astra);
  await h.aligned.idle(h.id);
  expect(h.session.model).toEqual(neon);
  expect(JSON.parse(readFileSync(h.local, "utf8"))).toMatchObject({ seen: 2, pick });
  expect(choices.saved()).toEqual(first);
  expect(await h.observe()).toEqual(target);
  choices.replace(first, grok, crypto.randomUUID(), undefined, ["owner"]);
  expect(await h.observe()).toEqual(target);
  choices.replace(choices.current(), astra, crypto.randomUUID(), undefined, ["contributor"]);
  expect(await h.observe()).toMatchObject({ source: "default", model: astra });
});

test("a launch not observed at cutover is temporary and cannot return on a role round trip", async () => {
  const h = fixture();
  h.session.time.created = 5;
  h.session.metadata = { origin: "ses_other", prefer: "agy/gemini-4-neon#xhigh" };
  expect(await h.observe()).toMatchObject({ source: "temporary", model: neon });
  h.role("task");
  expect(await h.observe()).toMatchObject({ source: "temporary", model: neon });
  h.role("ongoing");
  expect(await h.observe()).toMatchObject({ source: "default", model: astra });
  h.role("task");
  expect(await h.observe()).toMatchObject({ source: "default", model: astra });
});

test("a quota move interrupted after the switch stays automatic when the new default equals its destination", async () => {
  const h = fixture();
  choices.storage.write(h.local, { seen: -1, moving: { after: -1, from: astra, to: neon } });
  h.change(neon);
  const revision = crypto.randomUUID();
  choices.replace(choices.current(), neon, revision);
  await h.aligned.sweep();
  expect(choices.stored(choices.current()!, h.id).moving).toBeUndefined();
  expect(await h.observe()).toMatchObject({ source: "default", revision, model: neon });
  await assign(h.ctx, h.id, astra);
  h.change(neon);
  expect(await h.observe()).toMatchObject({ source: "pin", model: neon });
});

test("a Lab pin keeps the target during quota fallback, and a busy agent cannot replace it", async () => {
  const h = fixture();
  await assign(h.ctx, h.id, neon);
  expect(await h.lab(astra, h.legacy.revision)).toEqual(astra);
  expect(h.session.model).toEqual(neon);
  expect(await h.observe()).toMatchObject({ source: "pin", model: astra });
  h.session.time.busy = 8;
  expect(await h.agent(grok)).toMatchObject({ reason: "stale" });
  expect(await h.lab(grok)).toMatchObject({ type: "stale" });
  const pin = await h.observe();
  await h.lab(grok, pin.revision);
  expect(h.session.model).toEqual(neon);
  expect(await h.agent(astra, "ses_other")).toMatchObject({ reason: "stale" });
  await h.aligned.idle(h.id);
  expect(h.session.model).toEqual(grok);
});

test("Follow has an exact replay receipt after an old launch pin, even if undo deletes the switch", async () => {
  const h = fixture();
  h.session.metadata = { origin: "ses_other", pinned: true };
  h.session.time.created = 5;
  h.session.model = neon;
  h.sync();
  const pin = { model: neon, selectedAt: 5, revision: crypto.randomUUID() };
  choices.storage.write(h.local, { seen: -1, pick: pin });
  const old = await orchestratorDefault(h.aligned, [h.id]);
  expect(old).toEqual({
    active: true,
    ...input(astra),
    providerID: "openai-trend",
    revision: h.legacy.revision,
    next: { [h.id]: { ...input(neon), revision: pin.revision } },
  });
  expect(await roleDefaults(h.aligned, [h.id])).toMatchObject({ next: { [h.id]: { pinned: true } } });
  const token = crypto.randomUUID();
  expect(await h.follow(pin.revision, token)).toEqual({ ...input(astra), revision: token });
  expect(h.session.model).toEqual(astra);
  h.db.run("DELETE FROM session_message");
  const mark = readFileSync(h.local, "utf8");
  setSystemTime(20);
  expect(await h.follow(pin.revision, token)).toEqual({ ...input(astra), revision: token });
  expect(readFileSync(h.local, "utf8")).toBe(mark);
  expect(await h.follow(token)).toMatchObject({ type: "not_pinned" });
  expect(await h.follow(pin.revision)).toMatchObject({ type: "stale" });
  expect(await h.observe()).toMatchObject({ revision: token, source: "default" });
  expect(await h.lab(astra, token)).toEqual(astra);
  expect(await h.observe()).toMatchObject({ source: "pin", model: astra });
});

test("a fork ignores copied switch history, launch metadata, role and the parent's pin", async () => {
  const h = fixture();
  h.role("owner");
  h.session.metadata.pinned = true;
  h.session.metadata.origin = "ses_other";
  h.change(neon);
  expect(await h.observe()).toMatchObject({ source: "pin" });
  const fork = { ...h.session, id: "ses_fork", fork: { sessionID: h.id }, time: { created: 12 } };
  h.db.run("UPDATE session_message SET session_id = 'ses_fork'");
  expect(await read(h.ctx, choices.current()!, fork as never)).toMatchObject({
    source: "default",
    role: "contributor",
    revision: h.legacy.revision,
    model: astra,
  });
});

test("an agent choice survives no-role to Contributor but ends on a new revision even for the same default", async () => {
  const h = fixture();
  await h.agent(neon);
  h.role("task");
  expect(await h.observe()).toMatchObject({ source: "temporary", model: neon });
  choices.replace(choices.current(), astra, crypto.randomUUID(), undefined, ["contributor"]);
  expect(await h.observe()).toMatchObject({ source: "default", model: astra });
});

test("a usage wait ignores other roles, including a promotion to an already edited role", async () => {
  const h = fixture();
  h.session.time = { created: 1, busy: 5, idle: 6 };
  Object.assign(h.session, { outcome: "failed" });
  h.session.metadata = {
    park: {
      at: 7,
      by: h.id,
      resume: true,
      why: "Astra reached its usage limit",
      next: "Check before resuming",
      wake: { kind: "wait", timer: "aut_old", at: 100000, lapses: 0 },
    },
    waitInput: { id: "msg_ask", quota: "msg_reply" },
  };
  expect(waiting(h.session)).toBeDefined();
  const next = choices.replace(choices.current(), neon, crypto.randomUUID(), undefined, ["owner"]);
  await h.aligned.role(h.id);
  expect(h.session.model).toEqual(astra);
  h.role("owner");
  h.session.metadata.waitRole = next.roles.owner.revision;
  await h.aligned.role(h.id);
  expect(h.session.model).toEqual(astra);
  choices.replace(next, grok, crypto.randomUUID(), undefined, ["owner"]);
  await h.aligned.role(h.id);
  expect(h.session.model).toEqual(grok);
});

test("a launch choice is bound to its starting role, not to the first read", async () => {
  const h = fixture();
  h.role("coordinator");
  h.session.metadata.origin = "ses_parent";
  h.session.metadata.launchModel = choices.temporary(choices.current()!, "coordinator", grok);
  h.session.time.created = 5;
  h.session.model = grok;
  expect(choices.resolved(choices.current()!, h.session)).toMatchObject({ model: grok, source: "temporary" });
  choices.replace(choices.current(), neon, crypto.randomUUID(), undefined, ["coordinator"]);
  expect(await h.observe()).toMatchObject({ source: "default", model: neon });
});

test.each([
  { title: "[REFUSALS] Garden" },
  { title: "[CLOSED] Garden" },
  { agent: "julie" },
  { metadata: { automation: true } },
  { time: { archived: 4 } },
])("ineligible roots refuse pins, Follow and automatic moves: %j", async (change) => {
  const h = fixture();
  Object.assign(h.session, change);
  const revision = choices.replace(choices.current(), grok, crypto.randomUUID()).revision;
  expect(await h.lab(neon, revision)).toHaveProperty("type");
  expect(await h.follow(revision)).toHaveProperty("type");
  await h.aligned.role(h.id);
  expect(h.session.model).toEqual(astra);
});

test("remembered Home effort follows the default, but a later effort change pins even during undo", async () => {
  const h = fixture();
  h.session.time.created = 5;
  h.session.model = { ...opus, variant: "medium" };
  h.db.run("DELETE FROM session_message");
  expect(await h.observe()).toMatchObject({ source: "default", model: astra });
  Object.assign(h.session, { revert: {} });
  h.change({ ...opus, variant: "high" });
  await h.aligned.role(h.id);
  expect(await h.observe()).toMatchObject({ source: "pin", model: { id: opus.id, variant: "high" } });
  await h.lab(neon, (await h.observe()).revision);
  expect(h.session.model.id).toBe(opus.id);
  Object.assign(h.session, { revert: undefined });
  await h.aligned.role(h.id);
  expect(h.session.model).toEqual(neon);
});

test("a different model at Home creation is still a pin", async () => {
  const h = fixture();
  h.session.time.created = 5;
  h.session.model = grok;
  expect(await h.observe()).toMatchObject({ source: "pin", model: grok });
});

test("terminal switches between pooled Claude and Trend pin in either direction", async () => {
  const h = fixture();
  choices.replace(choices.current(), pooled, crypto.randomUUID());
  h.session.model = opus;
  h.change({ ...opus, providerID: "anthropic-cullyn" });
  expect(await h.observe()).toMatchObject({ source: "default", model: pooled });
  h.change(trend);
  expect(await h.observe()).toMatchObject({ source: "pin", model: trend });
  h.change(opus);
  expect(await h.observe()).toMatchObject({ source: "pin", model: pooled });
});

test("a named Claude default ignores an account-only change, but not an effort change", async () => {
  const h = fixture();
  choices.replace(choices.current(), opus, crypto.randomUUID());
  h.session.model = opus;
  h.change(trend);
  expect(await h.observe()).toMatchObject({ source: "default", model: opus });
  h.change({ ...opus, variant: "high" });
  expect(await h.observe()).toMatchObject({ source: "pin", model: { ...pooled, variant: "high" } });
});

test("Lab can pick without a revision only when the role block is unavailable", async () => {
  const h = fixture();
  expect(await h.lab(neon)).toMatchObject({ type: "stale" });
  h.aligned.supported = () => false;
  expect(await h.lab(neon, crypto.randomUUID())).toMatchObject({ type: "stale" });
  expect(await h.lab(neon)).toEqual(neon);
  expect(h.session.model).toEqual(neon);
  expect(await h.observe()).toMatchObject({ source: "pin", model: neon });
});

test("Lab and session_model switch Julie roots without recording a pin or temporary choice", async () => {
  const h = fixture();
  h.session.agent = "julie";
  h.sync();
  expect(await h.lab(neon)).toEqual(neon);
  expect(h.session.model).toEqual(neon);
  expect(await h.agent(grok)).toMatchObject({ ref: grok });
  expect(h.session.model).toEqual(grok);
  expect(existsSync(h.local)).toBe(false);
});

test("a Claude account change on a Julie root persists without touching Collab picks", async () => {
  const h = fixture();
  h.session.agent = "julie";
  h.session.model = { ...opus, providerID: "anthropic-cullyn" };
  await assign(h.ctx, h.id, opus);
  expect(h.session.model).toEqual(opus);
  expect(existsSync(h.local)).toBe(false);
});

test("a role edit preserves the other revisions and the login of a busy turn before its first request", async () => {
  const h = fixture();
  h.role("owner");
  h.session.time.busy = 8;
  h.sync();
  const original = choices.saved()!;
  const change = {
    roles: ["owner"],
    ...input(astra),
    expectedRevision: h.legacy.revision,
    revision: crypto.randomUUID(),
  } as const;
  const applied = await h.apply(change);
  expect(applied).toMatchObject({
    revision: change.revision,
    roles: { owner: input(astra), contributor: { providerID: "openai-trend" } },
  });
  const after = choices.current()!;
  expect(after.roles.owner).toMatchObject({ selectedAt: 10, revision: change.revision });
  for (const role of ["coordinator", "maintainer", "contributor"] as const)
    expect(after.roles[role]).toEqual(original.roles[role]);
  expect(h.request()).toBe("openai-trend");
  release(h.id);
  expect(h.request()).toBeUndefined();
  release(h.id);
  h.role("task");
  expect(h.request()).toBe("openai-trend");
  setSystemTime(30);
  expect(await h.apply(change)).toEqual(applied);
  expect(choices.current()).toEqual(after);
  expect(await h.apply({ ...change, roles: ["coordinator"] })).toMatchObject({ type: "stale" });
  expect(await h.apply({ ...change, revision: crypto.randomUUID() })).toMatchObject({ type: "stale" });
  expect(await setOrchestratorDefault(h.ctx, h.aligned, change, context)).toMatchObject({ type: "unsupported" });
  expect(await orchestratorDefault(h.aligned, [])).toMatchObject({
    revision: change.revision,
    providerID: "openai-trend",
  });
});

test("a fresh store requires four roles and a first role-specific launch uses its own default", async () => {
  const h = fixture();
  rmSync(h.global);
  const change = { roles: Effective.literals, ...input(astra), expectedRevision: "", revision: crypto.randomUUID() };
  expect(choices.saved()).toBeUndefined();
  expect(await roleDefaults(h.aligned, [])).toEqual({ active: false });
  expect(await h.apply({ ...change, roles: ["owner"] })).toMatchObject({ type: "stale" });
  expect(Schema.is(SetDefaults)({ ...change, roles: ["owner", "owner"] })).toBe(false);
  expect(Schema.is(SetDefaults)({ ...change, roles: ["contributor", "owner"] })).toBe(false);
  expect(await h.apply(change)).toMatchObject({ revision: change.revision });
  await h.apply({
    roles: ["coordinator"],
    ...input(grok),
    revision: crypto.randomUUID(),
    expectedRevision: change.revision,
  });
  expect(await starting(catalog, "coordinator")).toMatchObject(grok);
  expect(await starting(catalog)).toMatchObject(astra);
});

test("Grok is a root choice but neither a quota switch nor a child fallback", async () => {
  fixture();
  const ids = [opus.id, astra.id, neon.id];
  expect(picks).toContainEqual(expect.objectContaining({ providerID: "xai", modelID: grok.id, variant: "high" }));
  expect(policy([...ids, grok.id])).toEqual(ids);
  const results = await Promise.all([
    alternatives(catalog, new Set(), "root"),
    alternatives(catalog, new Set(), "child"),
  ]);
  for (const { open } of results) expect(open.map(({ model }) => model.id)).toEqual(ids);
});
