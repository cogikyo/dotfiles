import type { Plugin } from "@opencode/plugin/tui";
import { TextAttributes, type RGBA } from "@opentui/core";
import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { mix } from "../statusline/working.tsx";
import type { Group, LiveStore } from "./live.ts";
import type { Row } from "./rpc.ts";

export type Context = Plugin.Context;

export const bold = TextAttributes.BOLD;
export const secondary = (theme: Context["theme"]) => mix(theme.text.muted, theme.text.base, 0.25);
const underline = TextAttributes.UNDERLINE;
const railChars = {
  vertical: "┃",
  horizontal: " ",
  topLeft: "",
  bottomLeft: "",
  topRight: "",
  bottomRight: "",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
};

export function urgencyCue(row: Row, theme: Context["theme"]) {
  if (row.blocking) return { text: "● Blocking", fg: theme.text.feedback.warning.base };
  if (row.wait) return { text: "◐ Required", fg: theme.text.base };
  return { text: "○ Optional", fg: secondary(theme) };
}

export function Rail(props: { borderColor: RGBA; backgroundColor: RGBA; children: JSX.Element }) {
  return (
    <box
      border={["left"]}
      borderColor={props.borderColor}
      customBorderChars={railChars}
      backgroundColor={props.backgroundColor}
      paddingLeft={2}
      paddingRight={2}
      flexShrink={0}
    >
      {props.children}
    </box>
  );
}

export function Action(props: {
  context: Context;
  label: string;
  prefix?: string;
  run: () => void;
  primary?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  tone?: RGBA;
}) {
  const [over, hover] = createSignal(false);
  let down = false;
  const theme = () => props.context.theme;
  const color = () => {
    if (props.disabled) return theme().text.muted;
    if (over() || props.primary) return props.tone ?? theme().text.action.primary.selected;
    if (props.quiet) return secondary(theme());
    return props.tone ?? theme().text.base;
  };
  const attrs = () => {
    if (props.disabled) return 0;
    if (over()) return underline;
    return props.primary ? bold : 0;
  };
  return (
    <box
      flexDirection="row"
      maxWidth="100%"
      flexShrink={0}
      onMouseOver={() => hover(true)}
      onMouseOut={() => {
        hover(false);
        down = false;
      }}
      onMouseDown={(e) => {
        down = e.button === 0 && !props.disabled;
        e.stopPropagation();
      }}
      onMouseUp={(e) => {
        e.stopPropagation();
        const run = down && e.button === 0 && !e.isDragging && !props.disabled;
        down = false;
        if (run) props.run();
      }}
    >
      <Show when={props.prefix}>
        <text selectable={false} flexShrink={0} fg={color()} attributes={attrs()}>
          {props.prefix}
        </text>
      </Show>
      <text selectable={false} wrapMode="word" flexShrink={1} minWidth={0} fg={color()} attributes={attrs()}>
        {props.label}
      </text>
    </box>
  );
}

function SidebarRow(props: { context: Context; store: LiveStore; sessionID: string; row: Row; indent: boolean }) {
  const theme = () => props.context.theme;
  const selected = () => props.store.active(props.sessionID).row?.id === props.row.id;
  const cue = () => urgencyCue(props.row, theme());
  const mark = () => (props.store.open(props.sessionID).length === 1 ? "?" : selected() ? "›" : " ");

  return (
    <box flexDirection="row" gap={1} paddingLeft={props.indent ? 2 : 0}>
      <box flexGrow={1} flexShrink={1} minWidth={0} alignItems="flex-start">
        <Action
          context={props.context}
          primary={selected()}
          tone={selected() ? theme().hue.accent[200] : undefined}
          prefix={`${mark()} `}
          label={props.row.header}
          run={() => props.store.select(props.sessionID, props.row.id)}
        />
      </box>
      <Show when={props.row.terminal}>
        <text fg={theme().text.feedback.info.base} wrapMode="none" flexShrink={0}>
          ▸
        </text>
      </Show>
      <Show when={props.row.approval}>
        <text fg={theme().text.feedback.error.base} wrapMode="none" flexShrink={0}>
          ◆
        </text>
      </Show>
      <text fg={cue().fg} wrapMode="none" flexShrink={0}>
        {cue().text}
      </text>
    </box>
  );
}

function SidebarGroup(props: { context: Context; store: LiveStore; sessionID: string; group: Group }) {
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={props.group.child}>
        <text fg={secondary(props.context.theme)}>{`↳ ${props.group.title}`}</text>
      </Show>
      <For each={props.group.rows}>
        {(row) => (
          <SidebarRow
            context={props.context}
            store={props.store}
            sessionID={props.sessionID}
            row={row}
            indent={props.group.child}
          />
        )}
      </For>
    </box>
  );
}

export function Pager(props: { context: Context; store: LiveStore; sessionID: string; row: Row }) {
  const theme = () => props.context.theme;
  const list = () => props.store.open(props.sessionID);
  const index = () => list().findIndex((item) => item.id === props.row.id);
  const move = (delta: number) => {
    const items = list();
    if (items.length < 2) return;
    const at = Math.max(0, index());
    const next = items[(at + delta + items.length) % items.length];
    if (next) props.store.select(props.sessionID, next.id);
  };
  return (
    <Show when={list().length > 1}>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <Action context={props.context} label="‹" run={() => move(-1)} />
        <text fg={theme().text.base} wrapMode="none">
          {`${index() + 1} of ${list().length}`}
        </text>
        <Action context={props.context} label="›" run={() => move(1)} />
      </box>
    </Show>
  );
}

export function approvalLabel(row: Row) {
  if (row.check === "ready") return "◆ Ready";
  if (row.check === "verdict") return "◆ Verdict";
  return "◆ Approval";
}

function estimateLines(text: string, width: number) {
  const cols = Math.max(20, width);
  let total = 0;
  for (const line of text.split("\n")) total += Math.max(1, Math.ceil(line.length / cols));
  return total;
}

export function bodyLines(row: Row, details: boolean, width: number) {
  let count = estimateLines(row.text, width);
  if (row.terminal) {
    count += 1 + estimateLines(`$ ${row.terminal.command}`, width) + estimateLines(`in ${row.terminal.cwd}`, width);
  }
  if (details) {
    count += 1 + estimateLines(row.context, width);
    for (const opt of row.options) {
      if (opt.description?.trim()) count += estimateLines(`${opt.label} — ${opt.description}`, width);
    }
  }
  return count;
}

export function SidebarQuestions(props: { context: Context; store: LiveStore; sessionID: string }) {
  const open = createMemo(() => props.store.open(props.sessionID));
  const groups = createMemo(() => props.store.groups(props.sessionID));
  const theme = () => props.context.theme;

  return (
    <Show when={open().length}>
      <box flexDirection="column" flexShrink={0}>
        <Show when={open().length > 1}>
          <box flexDirection="row" gap={1}>
            <text fg={theme().hue.accent[200]} attributes={bold} wrapMode="none">
              ?
            </text>
            <text fg={secondary(theme())} wrapMode="none">
              {String(open().length)}
            </text>
          </box>
        </Show>
        <For each={groups()}>
          {(group) => (
            <SidebarGroup context={props.context} store={props.store} sessionID={props.sessionID} group={group} />
          )}
        </For>
      </box>
    </Show>
  );
}
