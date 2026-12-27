import { createMemo, For, onMount, Show, untrack } from "solid-js";
import type { Native } from "./native.ts";
import { Action, type Context } from "./sidebar.tsx";

export function ReturnActions(props: {
  context: Context;
  items: Pick<Parameters<typeof Action>[0], "label" | "run" | "prefix" | "tone">[];
  priority?: number;
}) {
  const { context, priority } = untrack(() => ({ context: props.context, priority: props.priority }));
  context.keymap.layer(() => ({
    priority: priority ?? 0,
    enabled: () => !!props.items.length,
    commands: [{ bind: "<leader>k", title: "Bring back card", group: "Session", run: () => props.items[0]?.run() }],
  }));
  return (
    <Show when={props.items.length}>
      <box paddingLeft={3} flexDirection="row" flexWrap="wrap" columnGap={3}>
        <For each={props.items}>{(item) => <Action context={context} {...item} />}</For>
      </box>
    </Show>
  );
}

export function NativeActions(props: { context: Context; forms: Native; sessionID: string }) {
  onMount(() => props.forms.mount(props.sessionID));
  const items = createMemo(() =>
    props.forms.cards(props.sessionID).map((form) => {
      const kind = form.metadata?.kind;
      const undo = props.forms.hidden(form)?.state === "undo";
      const title = kind === "question" ? (form.fields[0].title ?? form.title) : form.title;
      return { label: `${undo ? "Undo" : "Show"} · ${title}`, run: () => props.forms.show(form.id) };
    }),
  );
  return <ReturnActions context={props.context} items={items()} priority={1} />;
}
