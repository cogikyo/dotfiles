import type { Plugin } from "@opencode/plugin/tui";
import type { ColorInput } from "@opentui/core";
import { For, Show } from "solid-js";

const unseen =
  /([\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}\u034f\u115f\u1160\u2800\u3164\uffa0]|(?![ \n\t])[\s\u0085])/u;
const code = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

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
