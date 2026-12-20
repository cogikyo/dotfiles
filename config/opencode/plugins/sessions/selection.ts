import type { Plugin } from "@opencode/plugin/tui";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { current, draft, openRoot, remember, supported } from "./choices.ts";
import { provider } from "./roles.ts";

type Selection = { agent: string; model: Ref } & (
  | { type: "pick"; id: string; sessionID?: string }
  | { type: "create"; sessionID: string; pickID?: string; skip: boolean }
  | { type: "commit"; sessionID: string; skip: boolean }
);

const key = Symbol.for("opencode.sessions.selection");
type Draft = { id: string; model: Ref };
type State = { cycle?: "moving" | "picked"; revision?: string; drafts: Map<string, Draft> };
const host = globalThis as typeof globalThis & { [key]?: State };
const state: State = (host[key] ??= { drafts: new Map() });

export function cycling(reach: () => boolean, finish: () => void) {
  state.cycle = "moving";
  try {
    if (!reach()) return false;
    state.cycle = "picked";
    finish();
    return true;
  } finally {
    delete state.cycle;
  }
}

const homeKey = (ctx: Plugin.Context) => JSON.stringify([ctx.location?.directory, ctx.location?.workspaceID]);

const intent = (ref: Ref) => (state.cycle === "picked" ? { ...ref, providerID: provider(ref.providerID) } : ref);

export function selections(ctx: Plugin.Context) {
  const model = ctx.ui.model as typeof ctx.ui.model & {
    experimental?: { onSelection(handler: (event: Selection) => void): () => void };
  };
  if (!model.experimental || !supported(ctx.app)) return;
  let enabled = false;
  let generation = 0;
  const connect = async () => {
    const mine = ++generation;
    enabled = false;
    try {
      const info = await ctx.client.server.info();
      if (mine === generation) enabled = supported(info);
    } catch {
      return;
    }
  };
  model.experimental.onSelection((event) => {
    if (!enabled || state.cycle === "moving" || !isCollab(event.agent)) return;
    const choice = current(ctx.app);
    if (!choice) return;
    if (state.revision !== choice.revision) {
      state.revision = choice.revision;
      state.drafts.clear();
    }
    if (event.type === "create") {
      event.skip = true;
      const home = state.drafts.get(homeKey(ctx));
      draft(ctx.app, choice, event.sessionID, home && home.id === event.pickID ? home.model : undefined);
      return;
    }
    if (!event.sessionID) {
      if (event.type === "pick") state.drafts.set(homeKey(ctx), { id: event.id, model: intent(event.model) });
      return;
    }
    const session = ctx.data.session.get(event.sessionID);
    if (!session || !openRoot(ctx.app, session)) return;
    if (event.type === "commit") event.skip = true;
    else remember(choice, event.sessionID, intent(event.model));
  });
  void connect();
  return connect;
}
