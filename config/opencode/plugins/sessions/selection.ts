import type { Plugin } from "@opencode/plugin/tui";
import { createSignal, type Signal } from "solid-js";
import { mains } from "../anthropic/pool.ts";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { current, draft, follow, openRoot, remember, resolved, supported } from "./choices.ts";
import { missing } from "./model.ts";
import { pool } from "./picks.ts";
import { provider } from "./roles.ts";
import { message } from "./source.ts";

type Selection = { agent: string; model: Ref } & (
  | { type: "pick"; id: string; sessionID?: string; pickID?: string; effort: boolean }
  | { type: "create"; sessionID: string; pickID?: string; skip: boolean }
  | { type: "commit"; sessionID: string; skip: boolean }
  | { type: "read"; sessionID?: string; pickID?: string; choice?: Ref }
);

const key = Symbol.for("opencode.sessions.selection");
type State = {
  cycle?: "moving" | "picked";
  home?: { id: string; revision: string; model: Ref };
  watched?: Signal<undefined>;
  watcher?: ReturnType<typeof follow>;
};
const host = globalThis as typeof globalThis & { [key]?: State };
const state: State = (host[key] ??= {});
const [watched, changed] = (state.watched ??= createSignal(undefined, { equals: false }));

function phase(cycle?: State["cycle"]) {
  state.cycle = cycle;
  changed();
}

export function cycling(reach: () => boolean, finish: () => void) {
  phase("moving");
  try {
    if (!reach()) return false;
    phase("picked");
    finish();
    return true;
  } finally {
    phase();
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

type Choice = NonNullable<ReturnType<typeof current>>;

function intended(choice: Choice, scope: { sessionID?: string; pickID?: string }) {
  return scope.sessionID
    ? resolved(choice, scope.sessionID).model
    : (homePick(scope.pickID, choice.revision) ?? choice.model);
}

function picked(event: Extract<Selection, { type: "pick" }>, previous: Ref) {
  const pooled =
    previous.providerID === pool && previous.id === event.model.id && provider(event.model.providerID) === pool;
  return event.effort && pooled ? { ...previous, variant: event.model.variant } : intent(event.model);
}

export function selections(ctx: Plugin.Context) {
  const model = ctx.ui.model as typeof ctx.ui.model & {
    experimental?: { onSelection(handler: (event: Selection) => void): () => void };
  };
  if (!model.experimental || !supported(ctx.app)) return;
  let enabled = false;
  let generation = 0;
  const stopped = (error: unknown) =>
    ctx.ui.toast.show({ variant: "warning", title: "Reply choices stopped updating", message: message(error) });
  const track = () => {
    if (state.watcher) return;
    try {
      const watcher = follow(changed);
      watcher.once("error", (error) => {
        watcher.close();
        if (state.watcher === watcher) delete state.watcher;
        stopped(error);
      });
      state.watcher = watcher;
    } catch (error) {
      stopped(error);
    }
  };
  const connect = async () => {
    const mine = ++generation;
    const info = await ctx.client.server.info().catch(() => undefined);
    if (!info || mine !== generation) return;
    enabled = supported(info);
    if (enabled) track();
    changed();
  };
  const account = (ref: Ref, own: Ref, location = ctx.location) => {
    const list = ctx.data.location.model.list(location) ?? [];
    return [own.providerID, ...mains.map((main) => main.id)].find(
      (id) => provider(id) === pool && !missing(list, { ...ref, providerID: id }),
    );
  };
  const read = (event: Extract<Selection, { type: "read" }>) => {
    watched();
    if (!enabled || state.cycle || !isCollab(event.agent)) return;
    const choice = current(ctx.app);
    if (!choice) return;
    const session = event.sessionID ? ctx.data.session.get(event.sessionID) : undefined;
    if (event.sessionID && (!session || !openRoot(ctx.app, session))) return;
    const ref = intended(choice, event);
    if (matches(ref, event.model)) return;
    const providerID = ref.providerID === pool ? account(ref, event.model, session?.location) : ref.providerID;
    if (providerID) event.choice = { ...ref, providerID };
  };
  model.experimental.onSelection((event) => {
    if (event.type === "read") return read(event);
    if (!enabled || state.cycle === "moving" || !isCollab(event.agent)) return;
    const choice = current(ctx.app);
    if (!choice) return;
    if (event.type === "create") {
      event.skip = true;
      draft(ctx.app, choice, event.sessionID, homePick(event.pickID, choice.revision));
      return;
    }
    if (!event.sessionID) {
      if (event.type !== "pick") return;
      state.home = { id: event.id, revision: choice.revision, model: picked(event, intended(choice, event)) };
      return changed();
    }
    const session = ctx.data.session.get(event.sessionID);
    if (!session || !openRoot(ctx.app, session)) return;
    if (event.type === "commit") {
      event.skip = true;
      return;
    }
    remember(choice, event.sessionID, picked(event, intended(choice, event)));
    changed();
  });
  void connect();
  return connect;
}
