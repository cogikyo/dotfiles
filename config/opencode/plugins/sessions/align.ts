import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { candidate, format, type Ref } from "../lanes/pick.ts";
import { opened } from "../mail/store.ts";
import { busy, candidates, current, identify, managed, observe, resolved, roster, same, saved } from "./choices.ts";
import { enter, leave, listening, load, loaded, place, stalled } from "./locations.ts";
import { cooling, terminal } from "./recovery.ts";
import { provider } from "./roles.ts";
import { serial } from "./writes.ts";

const grace = 5_000;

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

function capable({ session, agent, model, event }: Plugin.Context) {
  const calls: readonly unknown[] = [
    session.get,
    session.switchModel,
    session.hook,
    agent.get,
    agent.list,
    model.default,
    model.list,
    event.subscribe,
  ];
  return calls.every((call) => typeof call === "function");
}

type Models = Parameters<typeof candidate>[0];

async function placed(models: Models, { model, selectedAt }: { model: Ref; selectedAt: number }) {
  const { providerID, id: modelID, variant } = model;
  const { open } = await candidate(models, { providerID: provider(providerID), modelID, variant }, "root");
  return open && !cooling(open, selectedAt) ? open : undefined;
}

export async function starting(models: Models) {
  const choice = current();
  const open = choice && (await placed(models, choice));
  return open && Model.Ref.parse(format(open));
}

async function align(ctx: Plugin.Context, sessionID: string, ending = false) {
  const choice = current();
  if (!choice) return;
  const read = async () => {
    const session = await ctx.session.get({ sessionID });
    if (!managed(ctx, session)) return;
    const target = await observe(ctx, choice, session);
    if (session.revert || (!ending && busy(session)) || current()?.revision !== choice.revision) return;
    return { ...session, target };
  };
  const before = await read();
  if (!before) return;
  const { model, target, fork, time } = before;
  const { revision } = target;
  const placing = revision === choice.revision && !fork && time.busy === undefined && time.idle === undefined;
  if (model && same(model, target.model) && !placing) return;
  const { data } = await ctx.model.list({ types: ["chat"] });
  const open = await placed(data, target);
  if (!open) return;
  const now = await read();
  if (now?.target.revision !== revision || (now.model && format(now.model) === format(open))) return;
  await ctx.session.switchModel({ sessionID, model: open });
  const after = await read();
  if (after?.target.revision !== revision) return;
  if (after.model && same(after.model, open)) prove(Date.now());
  else state.failed = true;
}

export function alignment(ctx: Plugin.Context, store: string, fail: (error: unknown) => void) {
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
        ({ id, model }) => !model || !same(JSON.parse(model), resolved(choice, id).model),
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
    ready: async () => {
      if (capable(ctx)) await load(ctx, ctx.location);
    },
    managed: (ids: readonly string[]) => candidates(ctx, store, ids, fail),
    supported: () => {
      const unreadable = saved() === null;
      if (state.unreadable && !unreadable) void sweep();
      state.unreadable = unreadable;
      return !unreadable && !state.failed && capable(ctx) && !missed(store);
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
