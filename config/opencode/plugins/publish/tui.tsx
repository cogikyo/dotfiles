import { Plugin } from "@opencode/plugin/tui";
import { CliRenderEvents, type BaseRenderable, type Renderable, type TextRenderable } from "@opentui/core";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";

type Context = Plugin.Context;
type Window = { first: number; last: number; total: number };

const REACH = 8;
const PADDING = 1;
const LEAST = 3;

function isText(node: BaseRenderable): node is TextRenderable {
  return "plainText" in node && "scrollHeight" in node;
}

function described(node: BaseRenderable, texts: ReadonlySet<string>, depth: number): TextRenderable | undefined {
  if (isText(node) && texts.has(node.plainText)) return node;
  if (depth === 0) return undefined;
  for (const child of node.getChildren()) {
    const found = described(child, texts, depth - 1);
    if (found) return found;
  }
}

function locate(anchor: Renderable, texts: ReadonlySet<string>) {
  for (let at = anchor.parent; at; at = at.parent) {
    const text = described(at, texts, REACH);
    if (text) return { container: at, text };
  }
}

function room(container: Renderable, text: TextRenderable, hinted: boolean) {
  const pane = container.parent;
  if (!pane) return Infinity;
  const siblings = pane.getChildren();
  const above = siblings[siblings.indexOf(container) - 1]?.height ?? 0;
  return pane.height - PADDING - above - (container.height - text.height - (hinted ? 1 : 0));
}

function Draft(props: { context: Context; sessionID: string }) {
  const texts = createMemo(() => {
    const form = props.context.data.session.form.list(props.sessionID)?.[0];
    if (form?.metadata?.kind !== "publish") return;
    return new Set(
      form.fields.flatMap((field) => (field.type === "string" && field.description ? [field.description] : [])),
    );
  });
  const [shown, setShown] = createSignal<Window | undefined>(undefined, {
    equals: (a, b) => a?.first === b?.first && a?.last === b?.last && a?.total === b?.total,
  });
  let anchor: Renderable | undefined;
  let fixed: TextRenderable | undefined;
  let content = "";
  let end = false;

  const release = () => {
    if (fixed && !fixed.isDestroyed) {
      fixed.height = "auto";
      fixed.scrollY = 0;
    }
    fixed = undefined;
    end = false;
    setShown(undefined);
  };

  const fit = () => {
    const wanted = texts();
    const found = wanted && anchor && !anchor.isDestroyed ? locate(anchor, wanted) : undefined;
    if (!found || found.text !== fixed || found.text.plainText !== content) release();
    if (!found) return;
    const { text } = found;
    const total = text.scrollHeight;
    const space = room(found.container, text, !!shown());
    if (total <= space) return release();
    const height = Math.max(LEAST, space - 1);
    if (text.height !== height) text.height = height;
    text.scrollY = end ? total - height : Math.min(text.scrollY, total - height);
    fixed = text;
    content = text.plainText;
    setShown({ first: text.scrollY + 1, last: Math.min(total, text.scrollY + height), total });
  };

  const page = (direction: 1 | -1) => {
    if (!fixed || fixed.isDestroyed) return;
    fixed.scrollY = Math.min(fixed.maxScrollY, Math.max(0, fixed.scrollY + direction * Math.max(1, fixed.height - 1)));
    end = fixed.scrollY >= fixed.maxScrollY;
    fit();
  };

  const active = createMemo(() => !!texts());
  createEffect(() => {
    if (!active()) return;
    props.context.renderer.on(CliRenderEvents.FRAME, fit);
    onCleanup(() => {
      props.context.renderer.off(CliRenderEvents.FRAME, fit);
      release();
    });
    props.context.keymap.layer(() => ({
      mode: "form",
      enabled: () => !!shown(),
      commands: [
        { bind: "pageup", run: () => page(-1) },
        { bind: "pagedown", run: () => page(1) },
      ],
    }));
  });

  return (
    <box ref={(node: Renderable) => (anchor = node)} flexShrink={0}>
      <Show when={texts() && shown()}>
        {(window) => (
          <box paddingLeft={3}>
            <text fg={props.context.theme.text.muted} wrapMode="none">
              {`PgUp/PgDn scroll · lines ${window().first}–${window().last} of ${window().total}`}
            </text>
          </box>
        )}
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "publish",
  setup(context) {
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <Draft context={context} sessionID={input.sessionID} />,
    });
  },
});
