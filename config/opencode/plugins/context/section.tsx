import { Plugin } from "@opencode/plugin/tui";
import { RGBA } from "@opentui/core";
import { spawn } from "node:child_process";
import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { animate, clock, tick } from "../statusline/working.tsx";

export const hover = RGBA.fromHex("#6380ec");
export const cyan = RGBA.fromHex("#50dec8");
export const glyph = {
  core: "\u{e272}",
  collab: "\u{f1218}",
  routing: "\u{f0781}",
  library: "\u{eb46}",
  nvim: "\u{e6ae}",
};

export function edit(context: Plugin.Context, file: string) {
  const child = spawn("hyprd", ["edit", file], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.once("error", (error) => fail(context, error.message || file));
  child.once("close", (code) => {
    if (code !== 0) fail(context, stderr.trim() || `hyprd exited ${code ?? "without a status"}: ${file}`);
  });
  child.unref();
}

export function fail(context: Plugin.Context, message: string) {
  context.ui.toast.show({ title: "Markdown open failed", message, variant: "warning" });
}

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinner(active: () => boolean) {
  createEffect(() => {
    if (active()) onCleanup(animate());
  });
  return () => frames[active() ? Math.floor(clock() / tick) % frames.length : 0];
}

export function Section(props: {
  context: Plugin.Context;
  title: string;
  detail: string;
  open?: boolean;
  collapsedIcon?: string;
  children: JSX.Element;
}) {
  const [pinned, setPinned] = createSignal<boolean>();
  const open = () => pinned() ?? props.open ?? true;
  const theme = () => props.context.theme.text;

  return (
    <box flexDirection="column">
      <box flexDirection="row" onMouseDown={() => setPinned(!open())}>
        <text fg={theme().base} wrapMode="none">
          {open() ? "▼ " : "▶ "}
        </text>
        <text fg={theme().base} wrapMode="none">
          <b>{props.title}</b>
        </text>
        <text fg={theme().muted} wrapMode="none">{` ${props.detail}`}</text>
        <Show when={!open() && props.collapsedIcon}>
          {(icon) => <text fg={cyan} wrapMode="none" flexShrink={0}>{` ${icon()}`}</text>}
        </Show>
      </box>
      <Show when={open()}>{props.children}</Show>
    </box>
  );
}
