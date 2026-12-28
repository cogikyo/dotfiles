import type { Plugin } from "@opencode/plugin/tui";
import {
  MouseEvent,
  type BoxRenderable,
  type Renderable,
  type ScrollBoxRenderable,
  type TextRenderable,
} from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { Schema } from "effect";
import { createEffect, createMemo, createRenderEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { leaves, textual } from "../byline/ledger.ts";
import { locate } from "../byline/scroll.ts";
import { spinner } from "../context/section.tsx";
import { activeForm, type Native } from "../question/native.ts";
import { goable } from "../publish/item.ts";
import { NativeActions } from "../question/return.tsx";
import { Action } from "../question/sidebar.tsx";
import { warning } from "../sessions/snooze/terms.ts";
import { framed } from "../statusline/prompt.ts";
import { card, closed, proposal } from "./card.ts";
import { Exact } from "../publish/exact.tsx";
import { flip, going, listed } from "./go.ts";
import { INTERRUPTED_NOTICE } from "./offer.ts";
import { Proposal } from "./rpc.ts";
import type { Live } from "./live.ts";
import { looks } from "./stake.ts";
import { palette, styled } from "./style.ts";

type Context = Plugin.Context;
type Review = ReturnType<Live["review"]>;

export type View = ReturnType<typeof view>;

const pane = "session-pane";
const ships = "workflow-ships";
const stored = Symbol("stored");
const indent = 3;
const chrome = 2;
const reply = 5;
const least = 3;
const UNCONFIRMED_NOTICE = "Workflow start unconfirmed. Do not retry.";

export function view(context: Context, live: Live, forms: Native) {
  const [shown, setShown] = createStore<Record<string, string | typeof stored | undefined>>({});
  const pending = (id: string) => {
    const form = activeForm(context.data.session.form, id);
    const value = form?.metadata?.workflow;
    if (form?.metadata?.kind === "workflow" && Schema.is(Proposal)(value) && form.id === value.id) return value;
  };
  const target = (id: string) => {
    const hidden = forms.cards(id).find((form) => form.sessionID === id && form.metadata?.kind === "workflow");
    if (hidden) {
      forms.show(hidden.id);
      setShown(id, undefined);
    }
    return pending(id)?.id ?? stored;
  };
  context.ui.slot({
    append: "session.composer.top",
    render: (input) => {
      const overlayOpen = () => shown[input.sessionID] === stored;
      const review = live.review(() => input.sessionID, overlayOpen);
      const unconfirmedFallback = () => overlayOpen() && review() === "unconfirmed" && !live.shown(input.sessionID);
      const offer = createMemo(() => pending(input.sessionID));
      createEffect((last?: string) => {
        const id = offer()?.id;
        if (last && last !== id && shown[input.sessionID] === last) setShown(input.sessionID, undefined);
        return id;
      });
      return (
        <>
          <NativeActions context={context} forms={forms} sessionID={input.sessionID} />
          <Show when={!offer() && !unconfirmedFallback() && review()}>
            {(status) => (
              <box paddingLeft={3} flexShrink={0}>
                <text fg={context.theme.text.feedback.warning.base}>
                  {status() === "unconfirmed" ? UNCONFIRMED_NOTICE : INTERRUPTED_NOTICE}
                </text>
              </box>
            )}
          </Show>
          <Show
            when={offer()}
            keyed
            fallback={
              <Show when={overlayOpen()}>
                <Card context={context} live={live} sessionID={input.sessionID} review={review} />
              </Show>
            }
          >
            {(next) => (
              <>
                <Show
                  when={shown[input.sessionID] === next.id}
                  fallback={<Card context={context} live={live} sessionID={input.sessionID} proposal={next} inline />}
                >
                  <Card context={context} live={live} sessionID={input.sessionID} proposal={next} />
                </Show>
                <Switches context={context} sessionID={input.sessionID} snoozing={live.snoozing(input.sessionID)} />
              </>
            )}
          </Show>
        </>
      );
    },
  });
  return {
    open: (sessionID: string) => setShown(sessionID, target(sessionID)),
    toggle: (sessionID: string) => {
      const next = target(sessionID);
      setShown(sessionID, shown[sessionID] === next ? undefined : next);
    },
  };
}

function Switches(props: { context: Context; sessionID: string; snoozing: boolean }) {
  const { context, sessionID } = untrack(() => ({ ...props }));
  const form = createMemo(() => activeForm(context.data.session.form, sessionID));
  const items = () => {
    const shown = form();
    return shown ? listed(shown) : [];
  };
  const able = () => items().filter(goable);
  const size = useTerminalDimensions();
  let scroll: ScrollBoxRenderable | undefined;
  const page = (way: 1 | -1) => () => {
    if (!scroll) return false;
    const { scrollTop } = scroll;
    scroll.scrollBy(way * Math.max(1, scroll.height - 1));
    return scroll.scrollTop === scrollTop ? false : undefined;
  };
  context.keymap.layer(() => ({
    mode: "form",
    priority: 1,
    enabled: () => able().length > 0,
    commands: [
      { bind: "pageup", run: page(-1) },
      { bind: "pagedown", run: page(1) },
      {
        bind: "g",
        title: "Switch Go or Ask me",
        group: "Form",
        run: () => {
          const shown = form();
          if (!shown) return;
          const all = able().every(({ id }) => going(shown, id));
          for (const { id } of able()) if (going(shown, id) === all) flip(shown, id);
        },
      },
    ],
  }));
  return (
    <Show when={items().length || props.snoozing ? form() : undefined} keyed>
      {(shown) => (
        <box
          id={ships}
          ref={(node: BoxRenderable) => follow(context, node, () => shown.title)}
          paddingLeft={indent}
          paddingRight={indent}
          flexDirection="column"
          flexShrink={0}
        >
          <scrollbox
            ref={(node: ScrollBoxRenderable) => (scroll = node)}
            maxHeight={Math.max(4, Math.floor(size().height * 0.35))}
            contentOptions={{ minHeight: 0 }}
            horizontalScrollbarOptions={{ visible: false }}
          >
            <For each={items()}>
              {(item) => (
                <>
                  <Action
                    context={context}
                    prefix={going(shown, item.id) ? "Go      " : "Ask me  "}
                    label={`${item.kind} ${item.target}`}
                    primary={going(shown, item.id)}
                    disabled={!goable(item)}
                    run={() => flip(shown, item.id)}
                  />
                  <Show when={item.kind === "post" && goable(item)}>
                    <Exact context={context} text={item.body} fg={context.theme.text.base} indent={8} />
                  </Show>
                </>
              )}
            </For>
          </scrollbox>
          <Show when={able().length}>
            <text fg={context.theme.text.muted}>g switches all</text>
          </Show>
          <Show when={props.snoozing}>
            <text fg={context.theme.text.feedback.warning.base} wrapMode="word">
              Project snoozing. {warning}
            </text>
          </Show>
        </box>
      )}
    </Show>
  );
}

function top(node: Renderable) {
  for (let at: Renderable | null = node; at; at = at.parent) if (at.id === pane) return at.y;
  return 0;
}

function hide(node: Renderable) {
  const transcript = locate(node);
  if (!transcript) return;
  // Byline paints after render, so z-index alone cannot cover the transcript.
  transcript.visible = false;
  return () => {
    if (!transcript.isDestroyed) transcript.visible = true;
  };
}

function Empty(props: { context: Context; review?: Review }) {
  const unconfirmed = () => props.review?.() === "unconfirmed";
  const text = () => props.context.theme.text;
  return (
    <text fg={unconfirmed() ? text().feedback.warning.base : text().muted} wrapMode="none">
      {unconfirmed() ? UNCONFIRMED_NOTICE : "No active workflow in this session."}
    </text>
  );
}

function limit(node: Renderable, below: Renderable) {
  const pane = below.parent;
  if (!pane) return 0;
  const free = pane.height - (below.height - node.height) - chrome;
  return Math.max(0, Math.min(least, free), Math.min(Math.floor(pane.height / 2), free - reply));
}

function hosted(node: Renderable, title?: string) {
  return node.parent?.getChildren().find((frame) => {
    const heading = framed(frame) ? frame.getChildren()[0]?.getChildren()[0]?.getChildren()[0] : undefined;
    return textual(heading) && leaves(heading.textNode).some(([, , text]) => text === title);
  });
}

type Pair = { width: number; left: Renderable; right: Renderable };
const arranged = new WeakMap<Renderable, Pair>();

function buttons(rows: Renderable[]) {
  if (rows.length !== 6) return;
  const [one, two, three] = rows.slice(0, 3).map((row) => {
    const node = row.getChildren()[0]?.getChildren()[1]?.getChildren().find(textual);
    return node && leaves(node.textNode)[0];
  });
  if (!one || !two || !three || !(one[2].startsWith("★ ") || one[2].endsWith(" (Recommended)"))) return;
  const lock = [one, two, three].findIndex(([, , label]) => label.includes(looks.focus.glyph));
  if (lock < 0) return;
  return { first: lock === 2 ? 1 : 0, recommended: one, second: two[2], right: lock === 2 ? three[2] : two[2] };
}

function pair(frame: Renderable) {
  const field = frame
    .getChildren()[0]
    ?.getChildren()
    .findLast((node) => node.getChildren().length);
  const list = field?.getChildren().at(-1);
  if (!list || !list.width) return;
  const previous = arranged.get(list);
  if (previous?.width === list.width) return previous;
  const rows = list.getChildren();
  const found = buttons(rows);
  if (!found) return;
  const {
    first,
    recommended: [node, at, text],
    second,
    right,
  } = found;
  const space = list.width - Bun.stringWidth(right) - 4;
  const label = text.replace(/^★ | \(Recommended\)$/g, "");
  const full = `${label} (Recommended)`;
  const shown = Bun.stringWidth(full) + 4 <= (first ? list.width : space) ? full : `★ ${label}`;
  if (text !== shown) node.replace(shown, at);
  const minimum = Bun.stringWidth(first ? second : shown) + 4;
  const left = Math.min(minimum + 2, space);
  list.flexDirection = "row";
  list.flexWrap = "wrap";
  const result = { width: list.width, left: rows[first], right: rows[first + 1] };
  for (const row of rows) row.width = "100%";
  if (space >= minimum) {
    result.left.width = left;
    result.right.width = list.width - left;
  }
  arranged.set(list, result);
  return result;
}

function move(context: Context, starts: Pair | undefined, side: "left" | "right") {
  if (!starts || context.renderer.currentFocusedEditor || starts.left.isDestroyed || starts.right.isDestroyed)
    return false;
  const from = side === "left" ? starts.right : starts.left;
  const to = starts[side];
  const number = from.getChildren()[0]?.getChildren()[0]?.getChildren().find(textual);
  if (from.y !== to.y || !number?.fg.equals(context.theme.text.formfield.focused)) return;
  const event = new MouseEvent(to, {
    type: "move",
    button: 0,
    x: to.x,
    y: to.y,
    modifiers: { shift: false, alt: false, ctrl: false },
  });
  event.stopPropagation();
  to.processMouseEvent(event);
}

function follow(context: Context, node: Renderable, title: () => string | undefined) {
  node.onLifecyclePass = () => {
    node.visible = !!hosted(node, title());
  };
  context.renderer.registerLifecyclePass(node);
  onCleanup(() => {
    node.onLifecyclePass = null;
    context.renderer.unregisterLifecyclePass(node);
  });
}

function Card(props: {
  context: Context;
  live: Live;
  sessionID: string;
  proposal?: Proposal;
  review?: Review;
  inline?: boolean;
}) {
  const [room, setRoom] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  const [bottom, setBottom] = createSignal<number | "100%">("100%");
  const title = () => activeForm(props.context.data.session.form, props.sessionID)?.title;
  let restore: (() => void) | undefined;
  onCleanup(() => restore?.());
  let scroll: ScrollBoxRenderable | undefined;
  let starts: Pair | undefined;
  const context = untrack(() => props.context);
  if (untrack(() => props.proposal)) {
    context.keymap.layer(() => ({
      mode: "form",
      priority: 1,
      commands: [
        { bind: "left", run: () => move(context, starts, "left") },
        { bind: "right", run: () => move(context, starts, "right") },
      ],
    }));
    context.keymap.layer(() => ({
      mode: "form",
      enabled: () => !props.inline || (clipped() && height() > 1),
      commands: [
        { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
        { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
      ],
    }));
  }
  const shown = createMemo(() => (props.proposal ? undefined : props.live.shown(props.sessionID)));
  const tones = createMemo(() => palette(props.context.theme, props.context.themeMode));
  const fit = (width: number) => Math.trunc(width) - (props.inline ? 2 * indent : 0);
  const frame = spinner(() => Object.values(shown()?.progress.phases ?? {}).includes("running"));
  const plan = createMemo(() => {
    if (!props.proposal || room() <= 0) return [];
    return props.inline ? closed(props.proposal, room()) : proposal(props.proposal, room());
  });
  const lines = () => plan().length + (props.inline ? 1 : 0);
  const clipped = () => lines() > height();
  const content = createMemo(() => {
    if (room() <= 0) return;
    if (props.proposal) return styled(plan(), tones());
    const current = shown();
    if (!current) return;
    return styled(card(current.workflow, room(), { ...current.progress, frame: frame() }), tones());
  });

  return (
    <box
      ref={(node: BoxRenderable) => {
        if (props.inline) follow(props.context, node, title);
      }}
      flexShrink={0}
      position={props.inline ? "relative" : "absolute"}
      bottom={props.inline ? undefined : bottom()}
      left={0}
      width="100%"
      paddingLeft={props.inline ? indent : 0}
      paddingRight={props.inline ? indent : 0}
      height={height()}
      zIndex={10}
      backgroundColor={props.context.theme.background.base}
      renderBefore={function (this: BoxRenderable) {
        const below = this.parent;
        if (!below) return;
        if (room() <= 0 && this.width > 0) setRoom(fit(this.width));
        const form = props.proposal && hosted(this, title());
        starts = form && pair(form);
        if (props.inline) return void setHeight(Math.min(lines(), limit(this, below)));
        const foot = (form && below.getChildren().find((node) => node.id === ships && node.visible)) ?? form;
        setBottom(foot ? below.y + below.height - foot.y : "100%");
        setHeight(Math.max(0, (foot ?? below).y - top(below)));
        restore ??= hide(this);
      }}
      onSizeChange={function () {
        setRoom(fit(this.width));
      }}
    >
      <Show when={props.proposal || shown()} fallback={<Empty context={props.context} review={props.review} />}>
        <Show when={content()}>
          {(text) => (
            <scrollbox
              ref={(node: ScrollBoxRenderable) => {
                scroll = node;
              }}
              flexGrow={1}
              minHeight={0}
              verticalScrollbarOptions={{ visible: false }}
              horizontalScrollbarOptions={{ visible: false }}
            >
              <text
                ref={(node: TextRenderable) =>
                  createRenderEffect(() => {
                    node.content = text();
                  })
                }
                wrapMode="none"
              />
            </scrollbox>
          )}
        </Show>
      </Show>
      <Show when={props.inline && height() > 1}>
        <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
          {[
            clipped() && `Showing ${height() - 1} of ${plan().length} lines`,
            `${props.context.keymap.shortcuts("workflow.view")[0] ?? "<leader>w"} full plan`,
            clipped() && "PgUp/PgDn scroll",
          ]
            .filter(Boolean)
            .join(" · ")}
        </text>
      </Show>
    </box>
  );
}
