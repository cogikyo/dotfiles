import { Plugin } from "@opencode/plugin/tui";
import { createEffect } from "solid-js";
import { Schema } from "effect";
import { createStore, reconcile } from "solid-js/store";
import { Pace } from "../statusline/pace.tsx";
import { mark } from "./mark.ts";
import { api, type FocusState } from "./rpc.ts";

type Context = Plugin.Context;

const loading = Schema.is(Schema.Struct({ type: Schema.Literal("rpc.unavailable") }));
const stale = Schema.is(Schema.Struct({ type: Schema.Literal("stale") }));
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
          if (id) void focus.load(id);
        });
        const state = () => focus.states[root() ?? ""];
        return (
          <Pace
            context={context}
            on={state()?.status === "on"}
            hue={undefined}
            open={(prompt) => mark(context, prompt)}
            fail={(reason) => focus.fail(new Error(`mark off, ${reason}`))}
          />
        );
      },
    });

    const exit = () => focus.exit().catch(focus.fail);
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "focus.exit",
          title: "Exit Focus",
          description: "Leave Focus for this run",
          group: "Session",
          palette: true,
          slash: { name: "focus" },
          run: exit,
        },
      ],
    }));
    context.keymap.layer(() => ({
      commands: [{ bind: "<leader>z", title: "Exit Focus", group: "Session", run: exit }],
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
    const { states: found } = await rpc.states({ rootIDs: [root], includeFormID: true }, options(root));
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

  const exit = async () => {
    const route = context.ui.router.current();
    const root = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    if (!root) return say("Open a session with a running Focus workflow");
    const shown = states[root];
    const formID = shown?.formID;
    if (!formID) {
      void load(root);
      if (!shown) return say("Focus is still loading here, so try again in a moment");
      if (shown.discussion) return say("Owner discussion Focus ends after this turn");
      if (shown.status === "on") return say("Couldn’t identify this Focus run");
      return say("No active Focus run to exit");
    }
    try {
      await rpc.set({ sessionID: root, formID, on: false }, options(root));
      const next = await sync(root);
      say(next.status === "off" ? "Focus off" : "The workflow changed. Focus is on.");
    } catch (error) {
      if (stale(error)) {
        void load(root);
        return say("Different workflow. Focus left unchanged.");
      }
      if (!loading(error)) throw error;
      void load(root);
      say("Focus is still loading here, so try again in a moment");
    }
  };

  const changed = rpc.events.on("changed", ({ data }) => {
    if (states[data.root]) void load(data.root);
  });
  const connected = context.data.on("server.connected", () => {
    for (const root of Object.keys(states)) void load(root);
  });
  const close = () => {
    closed = true;
    changed();
    connected();
  };

  return { states, load, exit, fail, close };
}
