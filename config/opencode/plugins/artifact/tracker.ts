import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";
import {
  applyNotes,
  decode,
  deliver,
  exempt,
  flowed,
  opening,
  phrase,
  settle,
  touch,
  type Arm,
  type Bound,
  type HookMessage,
  type Note,
  type State,
} from "./nudge.ts";
import {
  absorb,
  extract,
  linked,
  match,
  observe,
  regrouped,
  turn,
  words,
  type Entry,
  type Target,
  type Turn,
} from "./targets.ts";

export const NUDGE = "nudge/";

export type Kv = {
  readonly bound: (sessionID: string) => Promise<string | undefined>;
  readonly record: (name: string) => Promise<{ readonly links: readonly string[] } | undefined>;
  readonly entries: () => Promise<Entry[]>;
};

type Location = { readonly directory: string; readonly workspaceID?: string };
type Done = { readonly tool: string; readonly sessionID: string; readonly input: unknown } & {
  readonly status: "completed";
  result: Tool.Result;
};
export type Call = Done | { readonly tool: string; readonly sessionID: string; readonly status: "error" };
type User = { readonly id: string; readonly said: string };
type Tracker = ReturnType<typeof create>;

const Flowed = Schema.Struct({ start: Schema.optionalKey(Schema.Unknown), end: Schema.optionalKey(Schema.Unknown) });
const Hosted = Schema.Struct({
  type: Schema.Literal("tool"),
  id: Schema.String,
  name: Schema.String,
  state: Schema.Struct({ status: Schema.Literal("completed"), input: Schema.Unknown, content: Schema.Unknown }),
});
const hostedPart = Schema.is(Hosted);

const EMPTY = "No workflow is stored.";
const RECENT = 20;

const types = [
  "session.deleted",
  "session.moved",
  "session.inbox.enqueued",
  "session.inbox.cancelled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.tool.called",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;
type Watched = Extract<OpenCodeEvent, { type: (typeof types)[number] }>;

function cached<T>(cache: Map<string, Promise<T>>, sessionID: string, load: () => Promise<T>) {
  const known = cache.get(sessionID) ?? load();
  known.catch(() => cache.delete(sessionID));
  cache.set(sessionID, known);
  return known;
}

function append(content: Tool.Result["content"], note: string): Tool.Result["content"] {
  if (typeof content === "string") return `${content}\n\n${note}`;
  return [...(content ?? []), { type: "text", text: note }];
}

function create(ctx: Plugin.Context, kv: Kv) {
  const turns = new Map<string, Turn>();
  const recent = new Map<string, Map<string, Target>>();
  const epochs = new Map<string, Promise<string>>();
  const roots = new Map<string, Promise<boolean>>();
  const queues = new Map<string, Promise<unknown>>();
  const epoch = (sessionID: string) =>
    cached(epochs, sessionID, async () => {
      const [first] = await ctx.session.context({ sessionID });
      return first?.type === "compaction" ? first.id : "";
    });
  return {
    ctx,
    kv,
    base: ctx.location.directory,
    owned: new Set<string>(),
    armed: new Map<string, Arm>(),
    heads: new Map<string, string | undefined>(),
    queued: new Map<string, string>(),
    epoch,
    turns,
    recent,
    epochs,
    roots,
    current: (sessionID: string) => {
      const found = turns.get(sessionID) ?? turn();
      turns.set(sessionID, found);
      return found;
    },
    root: (sessionID: string) => cached(roots, sessionID, async () => !(await ctx.session.get({ sessionID })).parentID),
    exempt: async (sessionID: string) => exempt(await ctx.session.get({ sessionID })),
    update: (sessionID: string, change: (state: State) => State | Promise<State>) => {
      const run = (queues.get(sessionID) ?? Promise.resolve()).then(async () => {
        const before = decode(await ctx.storage.get(NUDGE + sessionID), await epoch(sessionID));
        const next = await change(before);
        if (next !== before) await ctx.storage.set(NUDGE + sessionID, next);
        return next;
      });
      const tail = run.catch(() => undefined);
      queues.set(sessionID, tail);
      void tail.then(() => queues.get(sessionID) === tail && queues.delete(sessionID));
      return run;
    },
    seen: (sessionID: string) => [
      ...new Map([...(recent.get(sessionID) ?? []), ...(turns.get(sessionID)?.targets ?? [])]).values(),
    ],
    mine: (location?: Location) =>
      location?.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID,
  };
}

async function binding(t: Tracker, sessionID: string): Promise<Bound | undefined> {
  const name = await t.kv.bound(sessionID);
  const found = name === undefined ? undefined : await t.kv.record(name);
  return name !== undefined && found ? { name, links: linked(found.links, t.base) } : undefined;
}

async function compose(t: Tracker, sessionID: string, kind: Note, arm: { targets: readonly Target[]; bound?: Bound }) {
  const shown = arm.targets.length ? arm.targets : t.seen(sessionID);
  const matches = match(await t.kv.entries(), [...shown, ...t.seen(sessionID)]);
  return phrase({ kind, current: arm.bound?.name, targets: shown, matches });
}

async function anchor(t: Tracker, sessionID: string, state: State, user: User & { head: boolean }) {
  const arm = user.head ? opening(state, user.said, t.base) : t.armed.get(sessionID);
  if (!arm || state.notes.some((item) => item.anchorID === user.id)) return state;
  if (!user.head) t.armed.delete(sessionID);
  if (user.head && (await t.exempt(sessionID))) return state;
  const bound = await binding(t, sessionID);
  if (arm.kind !== "regroup" && (arm.kind === "shift") !== (bound !== undefined)) return state;
  const text = await compose(t, sessionID, arm.kind, { targets: arm.targets, bound });
  t.current(sessionID).nudged = true;
  return deliver(state, arm, { kind: arm.kind, anchorID: user.id, text }, Date.now());
}

async function context<M extends HookMessage>(t: Tracker, sessionID: string, messages: M[]) {
  if (!(await t.root(sessionID))) return messages;
  t.owned.add(sessionID);
  const head = messages[0]?.id;
  if (t.heads.get(sessionID) !== head) {
    t.heads.set(sessionID, head);
    t.epochs.delete(sessionID);
  }
  const checkpoint = messages.length === 1 && (await t.epoch(sessionID)) !== "";
  const tail = messages.at(-1);
  const user =
    tail?.role === "user" && typeof tail.id === "string" ? { id: tail.id, said: words(tail.content) } : undefined;
  if (user && !checkpoint) absorb(t.current(sessionID), extract(user.said, t.base, true));
  const state = await t.update(sessionID, (before) =>
    user ? anchor(t, sessionID, before, { ...user, head: messages.length === 1 }) : before,
  );
  return state.notes.length ? applyNotes(messages, state.notes, state.epoch) : messages;
}

async function flow(t: Tracker, event: Done, into: Turn) {
  const { sessionID, input } = event;
  if (!Schema.is(Flowed)(input) || into.touched) return;
  const start = input.start !== undefined;
  if (!start && input.end !== true) return;
  if (await t.exempt(sessionID)) return;
  const bound = await binding(t, sessionID);
  if (!start && (bound || words(event.result.content).trim() === EMPTY)) return;
  const note = await compose(t, sessionID, start ? "start" : "end", { targets: [], bound });
  event.result = { ...event.result, content: append(event.result.content, note) };
  await t.update(sessionID, (state) => flowed(state, start, bound !== undefined, Date.now()));
}

async function after(t: Tracker, event: Call) {
  if (event.status !== "completed" || !(await t.root(event.sessionID))) return;
  t.owned.add(event.sessionID);
  const into = t.current(event.sessionID);
  if (event.tool === "workflow") return flow(t, event, into);
  if (event.tool === "compact") into.compacting = true;
  observe(into, event, t.base);
  if (regrouped(event))
    await t.update(event.sessionID, (state) => (state.pendingRegroup ? state : { ...state, pendingRegroup: true }));
}

async function hosted(t: Tracker, sessionID: string, into: Turn) {
  if (!into.hosted.size) return;
  const messages = await t.ctx.session.context({ sessionID });
  const parts = messages.flatMap((message) => (message.type === "assistant" ? message.content : []));
  for (const part of parts.filter(hostedPart))
    if (into.hosted.has(part.id))
      observe(into, { tool: part.name, input: part.state.input, result: { content: part.state.content } }, t.base);
}

async function finish(t: Tracker, sessionID: string) {
  const into = t.turns.get(sessionID) ?? turn();
  t.turns.delete(sessionID);
  if (!t.owned.delete(sessionID)) return;
  await hosted(t, sessionID, into);
  const kept = [...(t.recent.get(sessionID)?.values() ?? []), ...into.targets.values()].slice(-RECENT);
  t.recent.set(sessionID, new Map(kept.map((target) => [target.key, target])));
  if (await t.exempt(sessionID)) return;
  const bound = await binding(t, sessionID);
  const out: { arm?: Arm } = {};
  await t.update(sessionID, (state) => {
    const settled = settle(state, into, bound, Date.now());
    out.arm = settled.arm;
    return settled.state;
  });
  if (out.arm) t.armed.set(sessionID, out.arm);
  else t.armed.delete(sessionID);
}

async function compacted(t: Tracker, sessionID: string, here: boolean) {
  for (const cache of [t.epochs, t.armed, t.turns, t.owned, t.queued]) cache.delete(sessionID);
  if (!here || !(await t.root(sessionID))) return;
  const state = await t.update(sessionID, (unchanged) => unchanged);
  if (state.pendingRegroup && !(await t.exempt(sessionID))) t.armed.set(sessionID, { kind: "regroup", targets: [] });
}

function forget(t: Tracker, sessionID: string) {
  for (const cache of [t.owned, t.turns, t.armed, t.recent, t.epochs, t.roots, t.heads, t.queued])
    cache.delete(sessionID);
}

function cleared(t: Tracker, sessionID: string) {
  t.queued.delete(sessionID);
  const into = t.turns.get(sessionID);
  if (into) into.compacting = false;
}

async function track(t: Tracker, event: Watched) {
  const { sessionID } = event.data;
  switch (event.type) {
    case "session.deleted":
      forget(t, sessionID);
      return t.ctx.storage.remove(NUDGE + sessionID);
    case "session.moved":
      return forget(t, sessionID);
    case "session.inbox.enqueued":
      if (event.data.item.type !== "compaction" || !t.owned.has(sessionID)) return;
      t.queued.set(sessionID, event.data.inboxID);
      t.current(sessionID).compacting = true;
      return;
    case "session.inbox.cancelled":
      if (t.queued.get(sessionID) === event.data.inboxID) cleared(t, sessionID);
      return;
    case "session.compaction.failed":
      return cleared(t, sessionID);
    case "session.tool.called":
      if (event.data.executed && t.owned.has(sessionID)) t.current(sessionID).hosted.add(event.data.id);
      return;
    case "session.compaction.started":
      if (t.mine(event.location)) t.current(sessionID).compacting = true;
      return;
    case "session.compaction.ended":
      return compacted(t, sessionID, t.mine(event.location));
    case "session.execution.succeeded":
      return finish(t, sessionID);
    case "session.execution.failed":
    case "session.execution.interrupted":
      t.turns.delete(sessionID);
      t.owned.delete(sessionID);
  }
}

export function tracker(ctx: Plugin.Context, kv: Kv) {
  const t = create(ctx, kv);
  return {
    context: <M extends HookMessage>(sessionID: string, messages: M[]) => context(t, sessionID, messages),
    after: (event: Call) => after(t, event),
    watch: (fail: (what: string, error: unknown) => void) => {
      const controller = new AbortController();
      const loop = async () => {
        for await (const event of ctx.event.subscribe({ types, signal: controller.signal }))
          await track(t, event).catch((error: unknown) => fail("nudge event", error));
      };
      loop().catch((error: unknown) => {
        if (!controller.signal.aborted) fail("event stream", error);
      });
      return () => controller.abort();
    },
    touched: async (sessionID: string, links: readonly string[], detached: boolean) => {
      t.current(sessionID).touched = true;
      await t.update(sessionID, (state) => touch(state, linked(links, t.base), detached));
    },
  };
}
