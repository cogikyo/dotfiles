import { Plugin } from "@opencode/plugin";
import { Goal } from "@opencode/schema/goal";
import { Effect, Fiber, Schema } from "effect";
import { reconcileFocus } from "../agy/turn.ts";
import { located } from "../mail/store.ts";
import { serial } from "../sessions/writes.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { utc } from "../workflow/state.ts";
import { above, below, chain, open, type Links } from "./links.ts";
import { running } from "./plan.ts";
import { api, HIDDEN, type Followed, type FocusState } from "./rpc.ts";
import { flip, frees, line, resolve, Setting, standing, stored, unavailable, type Facts } from "./state.ts";

const PREFIX = "root/";
const DECIDER = "verify/decide";
const graph = Symbol.for("opencode.focus.graph");
const decode = Schema.decodeUnknownSync(Setting);

function known(facts: Facts | undefined) {
  try {
    return facts && resolve(facts);
  } catch {
    return undefined;
  }
}

function setting(key: string, value: unknown) {
  try {
    return decode(value);
  } catch (cause) {
    return new Error(`the stored setting ${key} can't be read`, { cause });
  }
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

function reader(ctx: Plugin.Context, file: string) {
  const settings = async (after?: string): Promise<[string, Setting | Error][]> => {
    const page = await ctx.storage.scan({ prefix: PREFIX, after, limit: 1000 });
    const found = page.entries.map(({ key, value }): [string, Setting | Error] => [
      key.slice(PREFIX.length),
      setting(key, value),
    ]);
    return page.next ? [...found, ...(await settings(page.next))] : found;
  };

  const gather = async (ids: readonly string[], links: Links) => {
    const held = new Map(await settings());
    const pinned = [...links.keys()].filter((id) => {
      const own = held.get(id);
      return own && "plan" in own;
    });
    const plans = await running(ctx, [...new Set([...ids, ...pinned])]);
    const own = (id: string) => (links.has(id) ? standing(held.get(id), plans.get(id)) : undefined);
    return new Map(
      ids
        .filter((id) => links.has(id))
        .map((id): [string, Facts] => [
          id,
          {
            own: own(id),
            plan: plans.get(id),
            chain: chain(id, links).map((root) => ({
              from: links.get(root)?.hidden ? HIDDEN : root,
              title: links.get(root)?.title ?? null,
              setting: own(root),
            })),
          },
        ]),
    );
  };

  const load = (ids: readonly string[]) => gather(ids, above(file, ids));
  const one = async (id: string) => {
    const facts = (await load([id])).get(id);
    if (!facts) throw new Error(`no session ${id}`);
    return facts;
  };
  return { gather, load, one };
}

async function pause(ctx: Plugin.Context, sessionID: string) {
  const goal = await ctx.rpc(Goal.Definition).get({ sessionID });
  if (goal?.status === "active") await ctx.session.command({ sessionID, name: "goal", text: "pause" });
}

export default Plugin.define({
  id: "focus",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("focus: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail = (what: string, error: unknown) =>
      log(Effect.logError(`focus: ${what} failed`, { error: explain(error) }));
    const file = located(ctx.app.channel);
    const { gather, load, one } = reader(ctx, file);

    const root = async (sessionID: string): Promise<string> => {
      const session = await ctx.session.get({ sessionID });
      return session.parentID ? root(session.parentID) : session.id;
    };

    const audience = async (sessionID: string, agent: string) => {
      const session = await ctx.session.get({ sessionID });
      if (!session.parentID) return { root: session.id, decider: agent === DECIDER };
      if (agent !== DECIDER) return;
      const parent = await ctx.session.get({ sessionID: session.parentID });
      return parent.parentID ? undefined : { root: parent.id, decider: true };
    };

    const announce = async (facts: ReadonlyMap<string, Facts>) => {
      for (const [id, found] of facts) {
        const now = known(found);
        if (now)
          await rpc.events
            .emit("changed", { root: id, on: now.on })
            .catch((error: unknown) => fail(`change event for ${id}`, error));
      }
    };

    const change = async (id: string, write: () => Promise<unknown>) => {
      const ids = [id, ...below(file, id)];
      const before = await load(ids);
      await write();
      const after = await load(ids);
      await announce(
        new Map([...after].filter(([key, facts]) => !Bun.deepEquals(known(before.get(key)), known(facts)))),
      );
      return after.get(id);
    };

    const turn = (id: string, on: boolean, choose: (facts: Facts) => Setting | undefined) =>
      serial(graph, async () => {
        const facts = await one(id);
        const next = choose(facts);
        if (next === facts.own) return facts;
        const after = await change(id, () =>
          next ? ctx.storage.set(PREFIX + id, next) : ctx.storage.remove(PREFIX + id),
        );
        if (on) pause(ctx, id).catch((error: unknown) => fail("goal pause", error));
        return after ?? facts;
      });

    const follow = (sessionID: string, under: string, role: Parameters<typeof ctx.session.update>[0]) =>
      serial(graph, async (): Promise<Followed> => {
        const links = above(file, [sessionID, under]);
        const link = links.get(sessionID);
        if (!link || !links.has(under)) throw new Error(`no session ${link ? under : sessionID}`);
        if (under === sessionID || chain(under, links).includes(sessionID)) return "cycle";
        if (link.origin !== under) {
          const now = (await gather([sessionID], links)).get(sessionID);
          links.set(sessionID, { ...link, origin: under });
          const then = (await gather([sessionID], links)).get(sessionID);
          if (!now || !then) throw new Error(`no session ${sessionID}`);
          if (frees(now, then)) return "off";
        }
        await change(sessionID, () => ctx.session.update({ ...role, metadata: { ...role.metadata, origin: under } }));
        return "followed";
      });

    const rpc = await ctx.rpc.register(api, {
      states: async ({ rootIDs }) => {
        const ids = [...new Set(rootIDs)];
        const found = await load(ids).catch((error: unknown) => {
          fail("states", error);
          return new Map<string, Facts>();
        });
        return {
          states: ids.map((id): FocusState => {
            const facts = found.get(id);
            if (!facts) return { root: id, status: "unavailable" };
            try {
              const { on, at, from } = resolve(facts);
              return { root: id, status: on ? "on" : "off", ...(at && { at }), ...(from && { from }) };
            } catch (error) {
              fail(`state of ${id}`, error);
              return { root: id, status: "unavailable" };
            }
          }),
        };
      },
      set: async ({ sessionID, on }) => {
        const id = await root(sessionID);
        const now = resolve(await turn(id, on, (facts) => flip(facts, on, utc())));
        return { root: id, on: now.on, ...(now.from && { from: now.from }) };
      },
      follow: ({ sessionID, under, title, metadata }) =>
        follow(sessionID, under, { sessionID, ...(title !== undefined && { title }), metadata }),
    });

    await ctx.session.hook("context", async (event) => {
      let text: string;
      try {
        const target = await audience(event.sessionID, event.agent);
        if (!target) return;
        text = line(await one(target.root), target.decider);
      } catch (error) {
        fail("context", error);
        text = unavailable;
      }
      event.system.push({ type: "text", text });
      await reconcileFocus(event.sessionID, text);
    });

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "focus",
        description:
          "Turn Focus on for this session when the user asks for Focus or says they want to make more of the decisions themselves. Feeling overwhelmed isn't a reason. Only the root session may call it. Only the user turns it off, with /focus.",
        input: Schema.Struct({}),
        options: { codemode: false },
        execute: async (_input, context) => {
          const session = await ctx.session.get({ sessionID: context.sessionID });
          if (session.parentID) throw new Error("focus: only the root session can turn Focus on");
          await turn(session.id, true, (facts) => {
            const own = stored(facts);
            return own?.on ? own : { on: true, at: utc() };
          });
          return {
            content:
              "Focus is on for this session. Load the focus skill and follow it. Tell Cullyn it's on here, that sessions following this one inherit it, and that only he can turn it off, with /focus.",
          };
        },
      }),
    );

    const controller = new AbortController();
    const plans = new Map<string, string>();
    const note = (ids: readonly string[]) =>
      serial(graph, async () => {
        for (const [id, plan] of await running(ctx, ids)) if (!(plan instanceof Error)) plans.set(id, plan.at);
      });
    await note(open(file)).catch((error: unknown) => fail("read running Focus plans", error));
    const replan = (id: string) =>
      serial(graph, async () => {
        const plan = (await running(ctx, [id])).get(id);
        if (plan instanceof Error) throw plan;
        const value = await ctx.storage.get(PREFIX + id);
        const setting = value === undefined ? undefined : decode(value);
        const spent = setting !== standing(setting, plan);
        if (!spent && plans.get(id) === plan?.at) return;
        if (spent) await ctx.storage.remove(PREFIX + id);
        if (plan) plans.set(id, plan.at);
        else plans.delete(id);
        await announce(await load(spent ? [id, ...below(file, id)] : [id]));
      });
    const forget = (id: string) =>
      serial(graph, async () => {
        plans.delete(id);
        await ctx.storage.remove(PREFIX + id);
        await announce(await load(below(file, id)));
      });

    const watchSessions = async () => {
      const types = ["session.deleted", "session.moved"] as const;
      for await (const { type, data } of ctx.event.subscribe({ types: [...types], signal: controller.signal })) {
        const { sessionID } = data;
        if (type === "session.deleted")
          await forget(sessionID).catch((error: unknown) => fail(`forget ${sessionID}`, error));
        else await note([sessionID]).catch((error: unknown) => fail(`read the plan of ${sessionID}`, error));
      }
    };
    const watchPlans = async () => {
      for await (const { data } of ctx.rpc(workflow).events.subscribe("changed", { signal: controller.signal }))
        await replan(data.root).catch((error: unknown) => fail(`follow the plan of ${data.root}`, error));
    };
    for (const [what, watch] of Object.entries({ session: watchSessions, workflow: watchPlans }))
      watch().catch((error: unknown) => {
        if (!controller.signal.aborted) fail(`${what} event stream`, error);
      });

    return () => controller.abort();
  },
});
