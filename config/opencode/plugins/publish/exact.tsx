import type { Plugin } from "@opencode/plugin/tui";
import type { ColorInput } from "@opentui/core";
import { For, Show } from "solid-js";
import { code, unseen } from "./item.ts";

export function Exact(props: { context: Plugin.Context; text: string; fg: ColorInput; indent?: number }) {
  return (
    <text fg={props.fg} paddingLeft={props.indent}>
      <For each={props.text.split(unseen)}>
        {(part, at) => (
          <Show when={at() % 2} fallback={part}>
            <span style={{ fg: props.context.theme.text.feedback.warning.base }}>{code(part)}</span>
          </Show>
        )}
      </For>
    </text>
  );
}
