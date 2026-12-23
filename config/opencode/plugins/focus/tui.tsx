import { Plugin } from "@opencode/plugin/tui";
import { createEffect } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { split } from "../sessions/tags.ts";
import { Pace } from "../statusline/pace.tsx";
import { mark } from "./mark.ts";
import { api, type FocusState } from "./rpc.ts";

type Context = Plugin.Context;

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
          if (id) focus.sync(id).catch(focus.fail);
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

  const options = (root: string) => {
    const session = context.data.session.get(root);
    return session ? { location: { directory: session.location.directory } } : undefined;
  };
  const fail = (error: unknown) =>
    context.ui.toast.show({
      message: `Focus: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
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

  const source = (state: FocusState | undefined) => {
    if (!state?.from) return undefined;
    const session = context.data.session.get(state.from);
    if (!session) void context.data.session.sync(state.from).catch(() => undefined);
    return session?.title ? split(session.title).plain : "another session";
  };

  const toggle = async () => {
    const route = context.ui.router.current();
    const root = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    if (!root) return say("Open a session to toggle Focus");
    const shown = states[root]?.status === "on";
    const now = await sync(root);
    if ((now.status === "on") !== shown) return say(`Focus is already ${now.status}`);
    await rpc.set({ sessionID: root, on: !shown }, options(root));
    const next = await sync(root);
    if (next.status === "off") return say(now.from ? "Focus off here" : "Focus off");
    say(next.from ? `Focus on, from ${source(next)}` : "Focus on");
  };

  const changed = rpc.events.on("changed", ({ data }) => {
    if (states[data.root]) sync(data.root).catch(fail);
  });
  const connected = context.data.on("server.connected", () => {
    for (const root of Object.keys(states)) sync(root).catch(fail);
  });
  const close = () => {
    changed();
    connected();
  };

  return { states, sync, source, toggle, fail, close };
}
