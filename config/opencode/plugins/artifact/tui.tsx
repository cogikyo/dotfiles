import { Plugin } from "@opencode/plugin/tui";
import { spawn } from "node:child_process";
import type { Renderable } from "@opentui/core";
import { createEffect, createSignal, on, onCleanup, Show, type Accessor } from "solid-js";
import { hover } from "../context/section.tsx";
import { title } from "../retitle/title.ts";
import { message } from "../sessions/source.ts";
import { api, type Slot, type View } from "./rpc.ts";

type Context = Plugin.Context;
type Choice = { link: string; main: boolean } | { session: string };

const glyph = "\u{f0031}";

function state(context: Context, sessionID: string) {
  const directory = context.data.session.get(sessionID)?.location.directory;
  return context.client
    .rpc(api)
    .state({ sessionID }, directory ? { location: { directory } } : undefined)
    .then((result) => result.artifact);
}

function fail(context: Context, error: unknown) {
  context.ui.toast.show({ message: `Artifact: ${message(error)}`, variant: "error" });
}

function open(context: Context, link: string) {
  const child = spawn("xdg-open", [link], { detached: true, stdio: "ignore" });
  child.once("error", (error) =>
    context.ui.toast.show({ title: "Open failed", message: error.message || link, variant: "error" }),
  );
  child.once("exit", (code) => {
    if (code)
      context.ui.toast.show({ title: "Open failed", message: `xdg-open exited ${code}: ${link}`, variant: "error" });
  });
  child.unref();
}

function place(context: Context, link: string, slot: Slot) {
  const failed = (text: string) => context.ui.toast.show({ title: "Open failed", message: text, variant: "error" });
  const child = spawn("hyprd", ["browser", "slot", slot.snapshot, String(slot.tab), new URL(link).href], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-1_024);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("error", (error) => {
    output ||= error.message;
  });
  child.once("close", (code) => {
    if (code !== 0) failed(output.trim() || `hyprd exited ${code ?? "without a status"}`);
  });
}

function main(context: Context, view: View) {
  if (view.slot) return place(context, view.links[0], view.slot);
  open(context, view.links[0]);
}

// The host's title box keeps a blank line under the title (`paddingBottom={1}` in routes/session/sidebar.tsx); close it while the row shows.
function tighten(row: Renderable) {
  let box: Renderable | null | undefined;
  let gone = false;
  queueMicrotask(() => {
    if (gone) return;
    box = title(row)?.parent;
    if (box) box.paddingBottom = 0;
  });
  onCleanup(() => {
    gone = true;
    if (box) box.paddingBottom = 1;
  });
}

function Row(props: { context: Context; sessionID: string; pulse: Accessor<number> }) {
  const [view, setView] = createSignal<View>();
  const [hovered, setHovered] = createSignal(false);
  const ink = () =>
    hovered() ? hover : props.context.theme.hue.interactive[props.context.themeMode === "light" ? 300 : 200];
  let latest = 0;
  const load = async (id: string) => {
    const request = ++latest;
    try {
      const next = await state(props.context, id);
      if (request === latest) setView(next);
    } catch (error) {
      if (request === latest) fail(props.context, error);
    }
  };
  createEffect(
    on(
      () => props.sessionID,
      () => {
        setView(undefined);
        setHovered(false);
      },
    ),
  );
  createEffect(() => {
    props.pulse();
    void load(props.sessionID);
  });

  return (
    <Show when={view()}>
      {(shown) => (
        <box
          ref={tighten}
          flexDirection="row"
          justifyContent="center"
          paddingRight={1}
          onMouseUp={() => main(props.context, shown())}
          onMouseOver={() => setHovered(true)}
          onMouseOut={() => setHovered(false)}
        >
          <text fg={ink()} wrapMode="none" flexShrink={0}>{`${glyph} `}</text>
          <text fg={ink()} wrapMode="none" truncate flexShrink={1} minWidth={0}>
            {shown().name}
          </text>
        </box>
      )}
    </Show>
  );
}

async function pick(context: Context) {
  const route = context.ui.router.current();
  if (route.type !== "session") return;
  const shown = await state(context, route.sessionID);
  if (!shown) return context.ui.toast.show({ message: "This session is not attached to an artifact", variant: "info" });
  const choice = await context.ui.dialog.select<Choice>({
    title: `Artifact ${shown.name}`,
    options: [
      ...shown.links.map((link, index) => ({ title: link, value: { link, main: index === 0 }, category: "Links" })),
      ...shown.sessions.map((session) => ({
        title: session.title,
        value: { session: session.id },
        category: "Sessions",
      })),
    ],
  });
  if (!choice) return;
  if ("link" in choice) return choice.main ? main(context, shown) : open(context, choice.link);
  context.ui.router.navigate({ type: "session", sessionID: choice.session });
}

export default Plugin.define({
  id: "artifact",
  setup(context) {
    const [pulse, setPulse] = createSignal(0);
    const changed = context.client.rpc(api).events.on("changed", () => void setPulse((count) => count + 1));

    context.ui.slot({
      before: "sidebar.content",
      render: (input) => <Row context={context} sessionID={input.sessionID} pulse={pulse} />,
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "artifact.open",
          title: "Open artifact",
          slash: { name: "artifact" },
          run: () => pick(context).catch((error: unknown) => fail(context, error)),
        },
      ],
    }));

    return changed;
  },
});
