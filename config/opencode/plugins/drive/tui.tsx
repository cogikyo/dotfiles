import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo } from "solid-js";
import { createStore } from "solid-js/store";
import { Pace } from "../statusline/pace.tsx";
import { lead, refresh } from "../statusline/working.tsx";
import { look } from "./look.ts";
import { api } from "./rpc.ts";

type Context = Plugin.Context;

export default Plugin.define({
  id: "drive",
  setup(context) {
    void refresh(); // Read the animations flag up front; `motion()` stays true until it resolves.
    const drive = connect(context);
    const root = (sessionID?: string) => (sessionID ? context.data.session.root(sessionID) : undefined);

    context.ui.slot({
      append: "prompt.footer",
      render: (input) => {
        const hue = createMemo(() => lead(context, input.sessionID));
        createEffect(() => {
          const id = root(input.sessionID);
          if (id) drive.sync(id).catch(drive.fail);
        });
        return (
          <Pace
            context={context}
            on={drive.on[root(input.sessionID) ?? ""] ?? false}
            hue={hue()}
            open={(prompt) => look(context.renderer, prompt)}
            fail={(reason) => drive.fail(new Error(`look off, ${reason}`))}
          />
        );
      },
    });

    const toggle = () => drive.toggle().catch(drive.fail);
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "drive.toggle",
          title: "Toggle drive",
          description: "Turn drive on or off for this session tree",
          group: "Session",
          palette: true,
          slash: { name: "drive" },
          run: toggle,
        },
      ],
    }));
    context.keymap.layer(() => ({
      commands: [{ bind: "<leader>d", title: "Toggle drive", group: "Session", run: toggle }],
    }));

    return drive.close;
  },
});

function connect(context: Context) {
  const rpc = context.client.rpc(api);
  const [on, setOn] = createStore<Record<string, boolean | undefined>>({});
  const turns = new Map<string, number>();
  const stale = new Set<string>();

  const options = (root: string) => {
    const session = context.data.session.get(root);
    return session ? { location: { directory: session.location.directory } } : undefined;
  };
  const fail = (error: unknown) =>
    context.ui.toast.show({
      message: `Drive: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      variant: "error",
    });
  const settle = async (root: string, request: Promise<{ root: string; on: boolean }>) => {
    const turn = turns.get(root) ?? 0;
    const state = await request;
    if ((turns.get(root) ?? 0) === turn) {
      stale.delete(state.root);
      setOn(state.root, state.on);
    }
    return state.on;
  };
  const sync = async (root: string) => {
    const turn = turns.get(root) ?? 0;
    try {
      return await settle(root, rpc.state({ sessionID: root }, options(root)));
    } catch (error) {
      if ((turns.get(root) ?? 0) === turn) stale.add(root);
      throw error;
    }
  };

  const toggle = async () => {
    const route = context.ui.router.current();
    const root = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    if (!root) return context.ui.toast.show({ message: "Open a session to toggle drive", variant: "warning" });
    const displayed = on[root];
    if (displayed === true) {
      const state = await settle(root, rpc.set({ sessionID: root, on: false }, options(root)));
      context.ui.toast.show(
        state ? { message: "Drive on", variant: "warning" } : { message: "Drive off", variant: "info" },
      );
      return;
    }
    if (displayed === undefined || stale.has(root)) {
      const current = await sync(root);
      context.ui.toast.show(
        current
          ? { message: "Drive is on", variant: "warning" }
          : { message: "Drive is off — toggle again to turn on", variant: "info" },
      );
      return;
    }
    const current = await sync(root);
    if (current) {
      context.ui.toast.show({ message: "Drive is already on", variant: "warning" });
      return;
    }
    const state = await settle(root, rpc.set({ sessionID: root, on: true }, options(root)));
    context.ui.toast.show(
      state ? { message: "Drive on", variant: "warning" } : { message: "Drive off", variant: "info" },
    );
  };

  const changed = rpc.events.on("changed", (event) => {
    turns.set(event.data.root, (turns.get(event.data.root) ?? 0) + 1);
    stale.delete(event.data.root);
    setOn(event.data.root, event.data.on);
  });
  const connected = context.data.on("server.connected", () => {
    for (const root of Object.keys(on)) {
      stale.add(root);
      sync(root).catch(fail);
    }
  });
  const close = () => {
    changed();
    connected();
  };

  return { on, sync, toggle, fail, close };
}
