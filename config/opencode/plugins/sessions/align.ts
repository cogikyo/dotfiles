import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Effect, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { ready } from "../anthropic/credentials.ts";
import { candidate, format, type Ref } from "../lanes/pick.ts";
import { opened } from "../mail/store.ts";
import { leader, survey } from "../openai/pool.ts";
import { card, preference, preferred } from "../openai/preference.ts";
import { usageProviders } from "../usage/providers.ts";
import {
  busy,
  candidates,
  current,
  type Default,
  identify,
  managed,
  observe,
  namesAccount,
  OpenAIPin,
  resolved,
  roster,
  saved,
  settled,
} from "./choices.ts";
import { enter, leave, listening, load, loaded, place, stalled } from "./locations.ts";
import { checkDefault } from "./model.ts";
import { astra, pool } from "./picks.ts";
import { blocked, cooling } from "./quota.ts";
import { terminal } from "./recovery.ts";
import { claude } from "./roles.ts";
import { serial } from "./writes.ts";

const grace = 5_000;
const brief = 500;

const relevant = Schema.is(
  Schema.Struct({
    type: Schema.Literals([
      "session.created",
      "session.forked",
      "session.model.selected",
      "session.renamed",
      "session.unarchived",
      "session.revert.cleared",
      "session.revert.committed",
      ...terminal,
    ]),
  }),
);
const ended = Schema.is(Schema.Struct({ type: Schema.Literals(terminal) }));

const key = Symbol.for("opencode.sessions.align");
type State = {
  proved: number;
  failed: boolean;
  unreadable: boolean;
  queued: Map<string | symbol, Promise<void>>;
  running: Map<string, number>;
};
const host = globalThis as typeof globalThis & { [key]?: State };
const state = (host[key] ??= { proved: 0, failed: false, unreadable: false, queued: new Map(), running: new Map() });

function prove(at: number) {
  if (at <= state.proved) return;
  state.proved = at;
  state.failed = false;
}

const unheard = `SELECT 1 FROM json_each(?1) r JOIN session_v2 s ON s.id = r.key
  WHERE s.time_idle > max(r.value, ?2) AND s.time_idle < ?3 LIMIT 1`;

function missed(store: string) {
  if (!state.running.size) return false;
  const running = JSON.stringify(Object.fromEntries(state.running));
  return opened(store, (db) => !!db.query(unheard).get(running, state.proved, Date.now() - grace));
}

const roots = `SELECT id, model FROM session_v2
  WHERE parent_id IS NULL AND time_archived IS NULL AND json_type(metadata, '$.closed') IS NULL ORDER BY time_updated`;

type Root = { id: string; model: string | null };

type Models = Parameters<typeof candidate>[0];

type Wanted = { model: Ref; selectedAt: number };

async function room(models: Models, { model, selectedAt }: Wanted, providerID = model.providerID) {
  const { id: modelID, variant } = model;
  const { open, serving, roomAt } = await candidate(models, { providerID, modelID, variant }, "root");
  return open && !cooling(open, selectedAt, roomAt) ? { ref: open, serving: serving ?? open.providerID } : undefined;
}

async function placed(models: Models, choice: Default, on?: Ref) {
  const open = await room(models, choice);
  if (open || !namesAccount(choice)) return open;
  const kept =
    on && on.providerID !== claudeAccounts.trend.id && claude.has(on.providerID)
      ? await room(models, choice, on.providerID)
      : undefined;
  return kept ?? room(models, choice, pool);
}

export async function starting(models: Models) {
  const choice = current();
  const open = choice && (await placed(models, choice));
  return open && Model.Ref.parse(format(open.ref));
}

type Log = (effect: Effect.Effect<void>) => void;
let verified = false;

async function account(ctx: Plugin.Context, choice: Default, log: Log) {
  const { data } = await ctx.model.list({ types: ["chat"] });
  if (!verified) {
    const { id, variant } =
      choice.model.providerID === usageProviders.openai.id
        ? choice.model
        : { id: astra.modelID, variant: astra.variant };
    verified = OpenAIPin.literals.every((providerID) => {
      const result = checkDefault(data, { providerID, id, variant });
      return "model" in result && result.model.providerID === usageProviders.openai.id && result.pin === providerID;
    });
    if (verified) log(Effect.logInfo("sessions: OpenAI defaults validated", { providers: OpenAIPin.literals }));
  }
  const open = await placed(data, choice);
  if (!open) return;
  if (open.serving === usageProviders.openai.id) {
    const list = await survey();
    const first = preference(choice);
    if (!first) return leader(list)?.id;
    const id = card(first);
    const login = list.find((item) => item.id === id);
    if (login && !login.tightest && login.reset === undefined) return;
    const predicted = preferred(list, id);
    return predicted?.tightest && predicted.id;
  }
  return claude.has(open.serving) || open.serving === usageProviders.agy.id ? open.serving : undefined;
}

async function align(ctx: Plugin.Context, sessionID: string, ending = false) {
  const choice = current();
  if (!choice) return;
  const read = async (assigned?: Ref) => {
    const session = await ctx.session.get({ sessionID });
    if (!managed(ctx, session)) return;
    const target = await observe(ctx, choice, session, assigned);
    if (blocked(ctx, session, target.selectedAt)) return;
    if (session.revert || (!ending && busy(session)) || current()?.revision !== choice.revision) return;
    return { ...session, target };
  };
  const before = await read();
  if (!before) return;
  const { model, target, fork, time } = before;
  const { revision } = target;
  const follows = target === choice;
  const placing = follows && !fork && time.busy === undefined && time.idle === undefined;
  const exact = follows && namesAccount(choice);
  if (model && settled(model, target.model) && !placing && !exact) return;
  const { data } = await ctx.model.list({ types: ["chat"] });
  const returning =
    !placing &&
    model &&
    claude.has(model.providerID) &&
    model.id === target.model.id &&
    (model.variant ?? "default") === (target.model.variant ?? "default") &&
    (exact || target.model.providerID === pool);
  const unavailable = returning ? [...claude].filter((id) => id !== model.providerID && !ready(id)) : [];
  const listed = data.filter(({ providerID }) => !unavailable.includes(providerID));
  const open = follows ? await placed(listed, choice, placing ? undefined : model) : await room(listed, target);
  if (!open) return;
  if (returning && open.serving === claudeAccounts.trend.id && target.model.providerID !== open.serving) return;
  const now = await read();
  if (now?.target.revision !== revision || (now.model && settled(now.model, open.ref))) return;
  await ctx.session.switchModel({ sessionID, model: open.ref });
  const after = await read(open.ref);
  if (after?.target.revision !== revision) return;
  if (after.model && settled(after.model, open.ref)) prove(Date.now());
  else state.failed = true;
}

export function alignment(ctx: Plugin.Context, store: string, fail: (error: unknown) => void, log: Log) {
  const once = (name: string | symbol, work: () => Promise<unknown>) => {
    const waiting = state.queued.get(name);
    if (waiting) return waiting;
    const run = serial(name, async () => {
      state.queued.delete(name);
      await work();
    }).catch(fail);
    state.queued.set(name, run);
    return run;
  };
  const queue = (sessionID: string) =>
    once(sessionID, async () => {
      if (!current()) return;
      const { agent, location } = await ctx.session.get({ sessionID });
      const here = loaded(location);
      if (here || agent !== undefined) await align(here ?? ctx, sessionID);
    });
  const sweep = () =>
    once(key, async () => {
      const choice = current();
      if (!choice) return;
      const behind = opened(store, (db) => db.query<Root, []>(roots).all()).filter(
        ({ id, model }) => !model || !settled(JSON.parse(model), resolved(choice, id).model),
      );
      const ids = behind.map(({ id }) => id);
      const due = await roster(store, ids);
      const away = new Map(due.filter((root) => !loaded(root) && !stalled(root)).map((root) => [place(root), root]));
      await Promise.all([...away.values()].map((root) => load(ctx, root).catch(fail)));
      for (const root of due) if (loaded(root)) await queue(root.id);
    });

  let closed = false;
  const settle = async () => {
    const { data } = await ctx.agent.list();
    if (closed) return;
    enter(ctx, data[0]?.id);
    await sweep();
  };

  return {
    ready: () => load(ctx, ctx.location),
    managed: (ids: readonly string[]) => candidates(ctx, store, ids, fail),
    account: (choice: Default) =>
      Promise.race([account(ctx, choice, log), Bun.sleep(brief).then(() => undefined)]).catch(() => undefined),
    supported: () => {
      const unreadable = saved() === null;
      if (state.unreadable && !unreadable) void sweep();
      state.unreadable = unreadable;
      return !unreadable && !state.failed && !missed(store);
    },
    prompt: (sessionID: string) => {
      state.running.set(sessionID, Date.now());
      return identify(ctx, sessionID)
        .then(() => align(ctx, sessionID))
        .catch(fail);
    },
    idle: (sessionID: string) => serial(sessionID, () => align(ctx, sessionID, true)).catch(fail),
    sweep,
    receive(event: OpenCodeEvent) {
      if (event.type === "session.execution.started" && event.created > state.proved)
        state.running.set(event.data.sessionID, event.created);
      if (
        (event.type === "model.updated" || (event.type === "agent.updated" && loaded(ctx.location))) &&
        event.location &&
        place(event.location) === place(ctx.location)
      )
        void settle().catch(fail);
      if (ended(event)) state.running.delete(event.data.sessionID);
      if (!relevant(event) || (event.type === "session.execution.interrupted" && event.data.reason === "shutdown"))
        return;
      if (ended(event)) prove(event.created);
      void queue(event.data.sessionID);
    },
    close() {
      closed = true;
      leave(ctx);
      if (!listening()) state.running.clear();
    },
  };
}

export type Alignment = ReturnType<typeof alignment>;
