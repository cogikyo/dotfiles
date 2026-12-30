import type { Plugin } from "@opencode/plugin/tui";
import { RGBA, TextAttributes, type BoxRenderable } from "@opentui/core";
import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { tint } from "../artifact/link.ts";
import { mix } from "../statusline/working.tsx";
import { inline, type Span } from "./inline.ts";
import type { Group, LiveStore } from "./live.ts";
import { hasRunner, readLink, type Row } from "./rpc.ts";

export type Context = Plugin.Context;

export const bold = TextAttributes.BOLD;
export const parchment = RGBA.fromHex("#F1CE96");
export const scroll = "\uef0d";
export const paper = (row: Row) => (readLink(row) ? { prefix: `${scroll} `, tone: parchment } : undefined);
const light = RGBA.fromHex("#e4e4e4");
const dark = RGBA.fromHex("#202020");
export const ink = (theme: Context["theme"]) => (theme.background.raised.base.g < 0.5 ? light : dark);
export const secondary = (theme: Context["theme"]) => mix(theme.background.raised.base, ink(theme), 0.7);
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
  if (row.wait) return { text: "◐ Required", fg: ink(theme) };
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

export function Prose(props: { context: Context; text: string | Span[] }) {
  const spans = createMemo(() => (typeof props.text === "string" ? inline(props.text) : props.text));
  return (
    <For each={spans()}>
      {({ text, bold: strong, italic, link }) =>
        link ? (
          <a href={link.url} style={{ bold: strong, italic, underline: true, fg: tint(props.context, false) }}>
            {text}
          </a>
        ) : (
          <span style={{ bold: strong, italic }}>{text}</span>
        )
      }
    </For>
  );
}

export function Action(props: {
  context: Context;
  label: string | Span[];
  prefix?: string;
  run: () => void;
  primary?: boolean;
  quiet?: boolean;
  choice?: "roomy" | "compact";
  disabled?: boolean;
  tone?: RGBA;
}) {
  const [over, hover] = createSignal(false);
  let box: BoxRenderable;
  let down = false;
  const label = createMemo(() => {
    const value = props.label;
    return typeof value === "string" ? { text: value } : { spans: value };
  });
  const linked = () => !!label().spans?.some(({ link }) => link);
  const hit = (x: number, y: number) => linked() && props.context.renderer.getLinkAt(x, y);
  const theme = () => props.context.theme;
  const color = () => {
    if (props.disabled) return theme().text.muted;
    if (props.choice) return ink(theme());
    if (over() || props.primary) return props.tone ?? theme().text.action.primary.selected;
    if (props.quiet) return secondary(theme());
    return props.tone ?? ink(theme());
  };
  const attrs = () => (!props.disabled && props.primary ? bold : 0);
  const within = (x: number, y: number) => x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
  return (
    <box
      ref={(node) => {
        box = node;
      }}
      flexDirection="row"
      maxWidth="100%"
      flexShrink={0}
      width={props.choice ? "100%" : undefined}
      paddingX={props.choice ? 2 : 0}
      paddingY={props.choice === "roomy" ? 1 : 0}
      backgroundColor={
        props.choice
          ? mix(theme().background.raised.base, ink(theme()), over() && !props.disabled ? 0.2 : 0.09)
          : undefined
      }
      onMouseOver={() => hover(true)}
      onMouseOut={() => {
        hover(false);
        down = false;
      }}
      onMouseDown={(e) => {
        down = e.button === 0 && !props.disabled && !hit(e.x, e.y);
        e.stopPropagation();
      }}
      onMouseDrag={() => {
        down = false;
      }}
      onMouseUp={(e) => {
        const pressed = down;
        down = false;
        if (hit(e.x, e.y)) return;
        if (e.isDragging && linked()) {
          const selection = props.context.renderer.getSelection();
          if (!selection?.isStart || selection.behavior !== "cell") return;
        }
        e.stopPropagation();
        if (pressed && e.button === 0 && (!e.isDragging || linked()) && !props.disabled && within(e.x, e.y))
          props.run();
      }}
    >
      <Show when={props.prefix}>
        <text
          selectable={false}
          flexShrink={0}
          fg={props.choice && !props.disabled ? theme().text.action.primary.selected : color()}
          attributes={attrs()}
        >
          {props.prefix}
        </text>
      </Show>
      <text selectable={linked()} wrapMode="word" flexShrink={1} minWidth={0} fg={color()} attributes={attrs()}>
        <Show when={label().spans} fallback={label().text}>
          {(spans) => <Prose context={props.context} text={spans()} />}
        </Show>
      </text>
    </box>
  );
}

function SidebarRow(props: { context: Context; store: LiveStore; sessionID: string; row: Row; indent: boolean }) {
  const theme = () => props.context.theme;
  const selected = () => props.store.active(props.sessionID).row?.id === props.row.id;
  const cue = () => urgencyCue(props.row, theme());
  const page = createMemo(() => paper(props.row));
  const mark = () => (props.store.open(props.sessionID).length === 1 ? "?" : selected() ? "›" : " ");

  return (
    <box flexDirection="row" gap={1} paddingLeft={props.indent ? 2 : 0}>
      <box flexGrow={1} flexShrink={1} minWidth={0} alignItems="flex-start">
        <Action
          context={props.context}
          primary={selected()}
          tone={page()?.tone ?? (selected() ? ink(theme()) : undefined)}
          prefix={page()?.prefix ?? `${mark()} `}
          label={inline(props.row.header)}
          run={() => props.store.select(props.sessionID, props.row.id)}
        />
      </box>
      <Show when={hasRunner(props.row)}>
        <text fg={theme().text.feedback.info.base} wrapMode="none" flexShrink={0}>
          ▸
        </text>
      </Show>
      <Show when={props.row.approval && !hasRunner(props.row)}>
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
        <text fg={ink(theme())} wrapMode="none">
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

export function SidebarQuestions(props: { context: Context; store: LiveStore; sessionID: string }) {
  const open = createMemo(() => props.store.open(props.sessionID));
  const groups = createMemo(() => props.store.groups(props.sessionID));
  const theme = () => props.context.theme;

  return (
    <Show when={open().length}>
      <box flexDirection="column" flexShrink={0}>
        <Show when={open().length > 1}>
          <box flexDirection="row" gap={1}>
            <text fg={ink(theme())} attributes={bold} wrapMode="none">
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
