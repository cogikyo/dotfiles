import { Plugin } from "@opencode/plugin/tui";
import { fallback as picks, pool } from "../sessions/picks.ts";
import { all, pick } from "./pool.ts";

type Ref = { providerID: string; modelID: string };

const key = (ref?: Ref) => `${ref?.providerID}/${ref?.modelID}`;

function reach(context: Plugin.Context, target: Ref) {
  const seen = new Set<string>();
  let current = context.ui.model.current();
  while (key(current) !== key(target)) {
    if (seen.has(key(current))) return false;
    seen.add(key(current));
    context.keymap.dispatch("model.cycle_favorite");
    current = context.ui.model.current();
  }
  return true;
}

export default Plugin.define({
  id: "anthropic",
  setup(context) {
    const where = () => {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : route.type;
    };

    const toggle = async (route: string) => {
      const start = context.ui.model.current();
      const index = picks.findIndex((model) => model.modelID === start?.modelID);
      const model = picks[(index + 1) % picks.length];
      const claude =
        model.providerID === pool ? await pick(model.modelID, all, route === "home" ? "launch" : "manual") : undefined;
      if (where() !== route || key(context.ui.model.current()) !== key(start)) return;
      const target = { providerID: claude?.account.id ?? model.providerID, modelID: model.modelID };
      if (!reach(context, target)) {
        const now = context.ui.model.current();
        const moved = key(now) === key(start) ? "" : `; selection is now ${key(now)}`;
        return context.ui.toast.show({
          variant: "error",
          title: "Model not switched",
          message: `Favorite ${key(target)} to switch to it${moved}`,
        });
      }
      context.ui.model.variant.set(model.variant);
      if (claude?.inactive)
        context.ui.toast.show({
          variant: "warning",
          message: "All Claude accounts are inactive; sign in to an active subscription",
        });
      else if (claude?.capped)
        context.ui.toast.show({
          variant: "warning",
          message: `All Claude accounts are capped for ${model.modelID}; using ${claude.account.label}, which reopens first`,
        });
    };

    let queue = Promise.resolve();
    context.keymap.layer(() => ({
      commands: [
        {
          id: "anthropic.model.toggle",
          title: "Cycle main model",
          group: "Agent",
          bind: "ctrl+m",
          run() {
            const route = where();
            const next = queue.then(() => toggle(route));
            queue = next.catch(() => undefined);
            return next;
          },
        },
      ],
    }));
  },
});
