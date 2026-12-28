import { Plugin } from "@opencode/plugin";
import { Effect, Fiber, Schema } from "effect";
import { reconcileFocus } from "../agy/turn.ts";
import { located } from "../mail/store.ts";
import { active, automated } from "../sessions/roles.ts";
import { serial as exclusive } from "../sessions/writes.ts";
import { focusPlans, serial, type Plan } from "../workflow/review.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { utc } from "../workflow/state.ts";
import { discussions, userTurn } from "./discussion.ts";
import { above, chain, open, roots } from "./links.ts";
import { api, RootID, type Followed, type FocusState } from "./rpc.ts";
import { applies, line, resolve, Setting, unavailable, type Facts } from "./state.ts";

const PREFIX = "root/";
const DECIDER = "verify/decide";
const graph = Symbol.for("opencode.focus.graph");
const decode = Schema.decodeUnknownSync(Setting, { onExcessProperty: "error" });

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

  const load = async (ids: readonly string[]) => {
    const found = roots(file, ids);
    const held = new Map(await settings());
    const plans = focusPlans(file, found);
    const read = async (id: string): Promise<[string, Facts]> => {
      const plan = plans.get(id);
      const discussion = !plan && discussions.get(id);
      try {
        const current = discussion && userTurn(file, await ctx.session.get({ sessionID: id })) === discussion.turn;
        return [id, { own: held.get(id), plan, discussion: current ? discussion.at : undefined }];
      } catch (cause) {
        return [id, { own: new Error(`can't read the discussion in ${id}`, { cause }) }];
      }
    };
    return new Map(await Promise.all(found.map(read)));
  };

  const one = async (id: string) => {
    const facts = (await load([id])).get(id);
    if (!facts) throw new Error(`no session ${id}`);
    return facts;
  };
  return { load, one, settings };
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
    const { load, one, settings } = reader(ctx, file);

    const announce = (id: string, on: boolean) =>
      rpc.events.emit("changed", { root: id, on }).catch((error: unknown) => fail(`change event for ${id}`, error));

    const exit = (id: string, formID: string) =>
      serial(id, async () => {
        const facts = (await load([id])).get(id);
        if (!facts) return false;
        const { on } = resolve(facts);
        const { plan } = facts;
        if (!plan || plan instanceof Error || !plan.at || !formID || plan.formID !== formID) return false;
        if (on) {
          await ctx.storage.set(PREFIX + id, { on: false, at: utc(), plan: plan.at, formID });
          await announce(id, false);
        }
        return true;
      });

    const follow = (sessionID: string, under: string, role: Parameters<typeof ctx.session.update>[0]) =>
      exclusive(graph, async (): Promise<Followed> => {
        const links = above(file, [sessionID, under]);
        const link = links.get(sessionID);
        if (!link || !links.has(under)) throw new Error(`no session ${link ? under : sessionID}`);
        if (under === sessionID || chain(under, links).includes(sessionID)) return "cycle";
        await ctx.session.update({ ...role, metadata: { ...role.metadata, origin: under } });
        return "followed";
      });

    const rpc = await ctx.rpc.register(api, {
      states: async ({ rootIDs, includeFormID }) => {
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
              const { on, at, formID } = resolve(facts);
              return {
                root: id,
                status: on ? "on" : "off",
                ...(at && { at }),
                ...(includeFormID && formID && { formID }),
                ...(includeFormID && facts.discussion && { discussion: true }),
              };
            } catch (error) {
              fail(`state of ${id}`, error);
              return { root: id, status: "unavailable" };
            }
          }),
        };
      },
      set: async ({ sessionID, formID }, context) => {
        if (!(await exit(sessionID, formID)))
          return context.error("stale", "That Focus workflow is no longer running.", { sessionID });
        return { root: sessionID, on: false };
      },
      follow: ({ sessionID, under, title, metadata }) =>
        follow(sessionID, under, { sessionID, ...(title !== undefined && { title }), metadata }),
    });

    await ctx.session.hook("context", async (event) => {
      let text: string;
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        const decider = event.agent === DECIDER;
        if (
          event.tools.focus &&
          (event.agent !== "collab" || active(session)?.role !== "owner" || session.metadata?.automation)
        )
          delete event.tools.focus;
        if (session.parentID && !decider) return;
        const root = session.parentID ? await ctx.session.get({ sessionID: session.parentID }) : session;
        if (root.parentID) return;
        const facts = await one(root.id);
        text = line(facts, decider);
      } catch (error) {
        delete event.tools.focus;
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
          "Assigned Owner only, outside workflows. After Cullyn's message or card answer this turn, turn Focus on to discuss a difficult choice. It stays on through mail and follow-ups. Turn it off before routine work or handoff. Returning to Auto never approves anything or takes a decision away from him.",
        input: Schema.Struct({ on: Schema.Boolean }),
        options: { codemode: false },
        execute: async ({ on }, context) => {
          const id = context.sessionID;
          return exclusive(id, () =>
            serial(id, async () => {
              const facts = await one(id);
              const now = resolve(facts);
              if (facts.plan) throw new Error("focus: only Cullyn controls Focus during a workflow");
              const session = await ctx.session.get({ sessionID: id });
              const turn = userTurn(file, session);
              if (!turn || context.agent !== "collab" || automated(session, context))
                throw new Error("focus: only an assigned Owner discussing this turn with Cullyn can switch modes");
              if (on !== now.on) {
                if (on) discussions.set(id, { turn, at: utc() });
                else discussions.delete(id);
                await announce(id, on);
              }
              return {
                content: on
                  ? "Focus is on for this discussion turn. Load the focus skill. Return to Auto before handing off."
                  : "Back in Auto. Decisions already brought to Cullyn still need his answer.",
              };
            }),
          );
        },
      }),
    );

    const controller = new AbortController();
    const plans = new Map<string, Plan>();
    const retire = async ([id, saved]: [string, Setting | Error]) => {
      if (!Schema.is(RootID)(id) || saved instanceof Error || "plan" in saved) return;
      await serial(id, async () => {
        const value = await ctx.storage.get(PREFIX + id);
        if (value === undefined || "plan" in decode(value)) return;
        await ctx.storage.remove(PREFIX + id);
        const plan = focusPlans(file, [id]).get(id);
        if (!(plan instanceof Error)) await announce(id, !!plan?.at);
      }).catch((error: unknown) => fail(`clear old setting of ${id}`, error));
    };
    const activate = async () => {
      await Promise.all((await settings()).map(retire));
      for (const [id, plan] of focusPlans(file, open(file))) if (!(plan instanceof Error)) plans.set(id, plan);
    };
    await activate().catch((error: unknown) => fail("activate", error));
    const replan = (id: string) =>
      serial(id, async () => {
        const plan = focusPlans(file, [id]).get(id);
        if (plan instanceof Error) throw plan;
        const value = await ctx.storage.get(PREFIX + id);
        const own = value === undefined ? undefined : decode(value);
        const spent = own && "plan" in own && !applies(own, plan);
        if (!spent && Bun.deepEquals(plans.get(id), plan)) return;
        if (spent) await ctx.storage.remove(PREFIX + id);
        if (plan) plans.set(id, plan);
        else plans.delete(id);
        await announce(id, resolve(await one(id)).on);
      });
    const forget = (id: string) =>
      serial(id, async () => {
        plans.delete(id);
        discussions.delete(id);
        await ctx.storage.remove(PREFIX + id);
      });

    const watchSessions = async () => {
      const types = [
        "session.deleted",
        "session.moved",
        "session.metadata.updated",
        "session.archived",
        "session.renamed",
        "session.inbox.delivered",
        "session.compaction.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
      ] as const;
      for await (const { type, data } of ctx.event.subscribe({ types: [...types], signal: controller.signal })) {
        const { sessionID } = data;
        try {
          if (type === "session.deleted") await forget(sessionID);
          else if (type === "session.moved") await replan(sessionID);
          if (discussions.has(sessionID))
            await serial(sessionID, async () => {
              if (!discussions.has(sessionID)) return;
              const facts = await one(sessionID);
              if (!facts.discussion && discussions.delete(sessionID)) await announce(sessionID, resolve(facts).on);
            });
        } catch (error) {
          fail(`refresh ${sessionID}`, error);
        }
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
