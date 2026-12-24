import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { LiveStore } from "../question/live.ts";
import type { Row } from "../question/rpc.ts";
import { Action, ink, type Context } from "../question/sidebar.tsx";
import { call, runIt, watch, type View } from "./runner.ts";
import { saved } from "./state.ts";

const retry = 2_000;

const going = (id: string) => {
  const found = saved(id);
  return !!found && !found.told;
};
const started = (row: Row) => row.terminal && row.settled?.choices?.includes(runIt);

function status(view: View) {
  if (view.ask) return "approve root";
  if (view.waiting) return view.hidden ? "password" : "input";
}

function Strip(props: { context: Context; id: string; command: string }) {
  const [view, show] = createSignal<View>();
  const stop = new AbortController();
  const follow = async () => {
    while (!stop.signal.aborted && going(props.id)) {
      try {
        for await (const next of watch(props.id, stop.signal)) {
          show(next);
          if (next.told) return;
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error)) throw error;
      }
      if (!stop.signal.aborted) await Bun.sleep(retry);
    }
  };
  const complain = (error: unknown) =>
    props.context.ui.toast.show({
      title: "Run",
      message: error instanceof Error ? error.message : String(error),
      variant: "error",
    });
  void follow().catch((error: unknown) => !stop.signal.aborted && complain(error));
  onCleanup(() => stop.abort());

  const act = (op: "window" | "stop") =>
    void call(props.id, op).then(({ ok, error }) => ok || complain(error ?? "It has already ended."), complain);
  const active = createMemo(() => {
    const now = view();
    return now && (now.phase === "starting" || now.phase === "live") ? now : undefined;
  });
  const theme = () => props.context.theme;

  return (
    <Show when={active()}>
      {(now) => (
        <box flexDirection="row" flexWrap="wrap" columnGap={3} paddingLeft={3} paddingRight={2} flexShrink={0}>
          <text fg={ink(theme())} wrapMode="none">{`▸ ${props.command}`}</text>
          <Show when={status(now())}>
            {(wants) => (
              <text fg={theme().text.feedback.warning.base} wrapMode="none">
                {wants()}
              </text>
            )}
          </Show>
          <box flexGrow={1} />
          <Action
            context={props.context}
            label={now().writer === "phone" ? "Take over" : "Open"}
            primary
            run={() => act("window")}
          />
          <Action context={props.context} label="Stop" quiet run={() => act("stop")} />
        </box>
      )}
    </Show>
  );
}

const brief = (command: string) => {
  const [first, ...rest] = command.split("\n");
  const shown = Array.from(first);
  return `${shown.length > 48 ? `${shown.slice(0, 47).join("")}…` : first}${rest.length ? ` +${rest.length}` : ""}`;
};

export function Runs(props: { context: Context; store: LiveStore; sessionID: string }) {
  const [ids, set] = createSignal<readonly string[]>([]);
  const rows = createMemo(() => props.store.rows(props.sessionID).filter(started));
  createEffect(
    on(rows, (found) => {
      const next = found.map(({ id }) => id).filter(going);
      if (next.join() !== ids().join()) set(next);
    }),
  );
  const command = (id: string) => brief(rows().find((row) => row.id === id)?.terminal?.command ?? "Run");
  return <For each={ids()}>{(id) => <Strip context={props.context} id={id} command={command(id)} />}</For>;
}
