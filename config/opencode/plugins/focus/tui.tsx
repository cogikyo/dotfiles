import { Plugin } from "@opencode/plugin/tui";
import { createEffect, onCleanup } from "solid-js";
import { Schema } from "effect";
import { createStore, reconcile } from "solid-js/store";
import { split } from "../sessions/tags.ts";
import { Pace } from "../statusline/pace.tsx";
import { mark } from "./mark.ts";
import { api, HIDDEN, type FocusState } from "./rpc.ts";

type Context = Plugin.Context;

const loading = Schema.is(Schema.Struct({ type: Schema.Literal("rpc.unavailable") }));
const worded = Schema.is(Schema.Struct({ message: Schema.String }));
const retry = 2000;

export default Plugin.define({
  id: "focus",
  setup(context) {
    const focus = connect(context);

    context.ui.slot({
      append: "prompt.footer",
      render: (input) => {
        const root = () => (input.sessionID ? context.data.session.root(input.sessionID) : undefined);
        createEffect(() => {
          const id = root();
          if (!id) return;
          focus.refresh(id);
          onCleanup(context.data.on("session.renamed", () => focus.refresh(id)));
          onCleanup(context.data.on("session.deleted", () => focus.refresh(id)));
        });
        const state = () => focus.states[root() ?? ""];
        return (
          <Pace
            context={context}
            on={state()?.status === "on"}
            hue={undefined}
            open={(prompt) => mark(context, prompt, focus.source(state()))}
            fail={(reason) => focus.fail(new Error(`mark off, ${reason}`))}
          />
        );
      },
    });

    const toggle = () => focus.toggle().catch(focus.fail);
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "focus.toggle",
          title: "Toggle focus",
          description: "Turn Focus on or off for this session and the sessions that follow it",
          group: "Session",
          palette: true,
          slash: { name: "focus" },
          run: toggle,
        },
      ],
    }));
    context.keymap.layer(() => ({
      commands: [{ bind: "<leader>z", title: "Toggle focus", group: "Session", run: toggle }],
    }));

    return focus.close;
  },
});

function connect(context: Context) {
  const rpc = context.client.rpc(api);
  const [states, setStates] = createStore<Record<string, FocusState | undefined>>({});
  const latest = new Map<string, number>();
  let closed = false;

  const options = (root: string) => {
    const session = context.data.session.get(root);
    return session ? { location: { directory: session.location.directory } } : undefined;
  };
  const fail = (error: unknown) =>
    context.ui.toast.show({
      message: `Focus: ${worded(error) ? error.message : "something went wrong"}`,
      variant: "error",
    });
  const say = (message: string) => context.ui.toast.show({ message, variant: "info" });

  const sync = async (root: string) => {
    const ticket = (latest.get(root) ?? 0) + 1;
    latest.set(root, ticket);
    const { states: found } = await rpc.states({ rootIDs: [root] }, options(root));
    const state = found.find((entry) => entry.root === root);
    if (!state || state.status === "unavailable") throw new Error("couldn’t read its state");
    if (latest.get(root) === ticket) setStates(root, reconcile(state));
    return state;
  };

  const load = async (root: string): Promise<void> => {
    try {
      await sync(root);
    } catch (error) {
      if (!loading(error)) return fail(error);
      const ticket = latest.get(root);
      await Bun.sleep(retry);
      if (!closed && latest.get(root) === ticket) return load(root);
    }
  };

  const refresh = (root: string) => {
    setStates(root, (state) => (state?.from ? { ...state, from: HIDDEN } : state));
    void load(root);
  };

  const source = (state: FocusState | undefined) => {
    if (!state?.from) return undefined;
    if (state.from === HIDDEN) return "another session";
    const session = context.data.session.get(state.from);
    if (!session) void context.data.session.sync(state.from).catch(() => undefined);
    return session?.title ? split(session.title).plain : "another session";
  };

  const toggle = async () => {
    const route = context.ui.router.current();
    const root = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    if (!root) return say("Open a session to toggle Focus");
    try {
      await flip(root);
    } catch (error) {
      if (!loading(error)) throw error;
      void load(root);
      say("Focus is still loading here, so try again in a moment");
    }
  };

  const flip = async (root: string) => {
    const shown = states[root]?.status === "on";
    const now = await sync(root);
    if ((now.status === "on") !== shown) return say(`Focus is already ${now.status}`);
    await rpc.set({ sessionID: root, on: !shown }, options(root));
    const next = await sync(root);
    if (next.status === "off") return say(now.from ? "Focus off here" : "Focus off");
    const name = source(states[root]);
    say(name ? `Focus on, from ${name}` : "Focus on");
  };

  const changed = rpc.events.on("changed", ({ data }) => {
    if (states[data.root]) void load(data.root);
  });
  const connected = context.data.on("server.connected", () => {
    for (const root of Object.keys(states)) refresh(root);
  });
  const close = () => {
    closed = true;
    changed();
    connected();
  };

  return { states, refresh, source, toggle, fail, close };
}
