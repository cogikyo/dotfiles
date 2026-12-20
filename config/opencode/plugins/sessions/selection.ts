import type { Plugin } from "@opencode/plugin/tui";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { chosen, current, draft, openRoot, remember, supported } from "./choices.ts";
import { provider } from "./roles.ts";

type Selection = { agent: string; model: Ref } & (
  | { type: "pick"; id: string; sessionID?: string }
  | { type: "create"; sessionID: string; pickID?: string; skip: boolean }
  | { type: "commit"; sessionID: string; skip: boolean; keep?: () => boolean }
  | { type: "step"; sessionID: string; actual: Ref; release: boolean }
);

const key = Symbol.for("opencode.sessions.selection");
type State = { cycle?: "moving" | "picked"; home?: { id: string; revision: string; model: Ref } };
const host = globalThis as typeof globalThis & { [key]?: State };
const state: State = (host[key] ??= {});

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

const intent = (ref: Ref) => (state.cycle === "picked" ? { ...ref, providerID: provider(ref.providerID) } : ref);

function matches(choice: Ref, actual: Ref) {
  return (
    choice.id === actual.id &&
    (choice.variant ?? "default") === (actual.variant ?? "default") &&
    (choice.providerID === actual.providerID || choice.providerID === provider(actual.providerID))
  );
}

function homePick(id: string | undefined, revision: string) {
  const home = state.home;
  return home && home.id === id && home.revision === revision ? home.model : undefined;
}

export function selections(ctx: Plugin.Context) {
  const model = ctx.ui.model as typeof ctx.ui.model & {
    experimental?: { onSelection(handler: (event: Selection) => void): () => void };
  };
  if (!model.experimental || !supported(ctx.app)) return;
  let enabled = false;
  let generation = 0;
  const connect = async () => {
    const mine = ++generation;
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
    if (event.type === "create") {
      event.skip = true;
      draft(ctx.app, choice, event.sessionID, homePick(event.pickID, choice.revision));
      return;
    }
    if (!event.sessionID) {
      if (event.type === "pick") state.home = { id: event.id, revision: choice.revision, model: intent(event.model) };
      return;
    }
    const session = ctx.data.session.get(event.sessionID);
    if (!session || !openRoot(ctx.app, session)) return;
    if (event.type === "step") {
      event.release = matches(chosen(choice, event.sessionID) ?? choice.model, event.actual);
    } else if (event.type === "commit") {
      event.skip = true;
      event.keep = () => {
        const latest = current(ctx.app);
        const pin = latest && chosen(latest, event.sessionID);
        return !!pin && matches(pin, event.model);
      };
    } else remember(choice, event.sessionID, intent(event.model));
  });
  void connect();
  return connect;
}
