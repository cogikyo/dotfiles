import type { Plugin } from "@opencode/plugin/tui";
import type { BoxRenderable, Renderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import { Schema } from "effect";
import { createMemo, createRenderEffect, createSignal, onCleanup, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { locate } from "../byline/scroll.ts";
import { spinner } from "../context/section.tsx";
import { card, review } from "./card.ts";
import { Proposal } from "./rpc.ts";
import type { Live } from "./live.ts";
import { palette, styled } from "./style.ts";

type Context = Plugin.Context;

export type View = ReturnType<typeof view>;

const pane = "session-pane";

export function view(context: Context, live: Live) {
  const [open, setOpen] = createStore<Record<string, boolean>>({});
  const [hidden, setHidden] = createStore<Record<string, string>>({});
  const pending = (id: string) => {
    const form = context.data.session.form.list(id)?.[0];
    const value = form?.metadata?.workflow;
    if (form?.metadata?.kind === "workflow" && Schema.is(Proposal)(value) && form.id === value.id) return value;
  };
  context.ui.slot({
    append: "session.composer.top",
    render: (input) => {
      const proposal = createMemo(() => pending(input.sessionID));
      return (
        <Show
          when={proposal()?.id !== hidden[input.sessionID] && proposal()}
          keyed
          fallback={
            <Show when={!proposal() && open[input.sessionID]}>
              <Card context={context} live={live} sessionID={input.sessionID} />
            </Show>
          }
        >
          {(offer) => <Card context={context} live={live} sessionID={input.sessionID} proposal={offer} />}
        </Show>
      );
    },
  });
  return {
    open: (sessionID: string) => (pending(sessionID) ? setHidden(sessionID, "") : setOpen(sessionID, true)),
    toggle: (sessionID: string) => {
      const offer = pending(sessionID);
      if (!offer) return setOpen(sessionID, !open[sessionID]);
      setHidden(sessionID, hidden[sessionID] === offer.id ? "" : offer.id);
    },
  };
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

function Card(props: { context: Context; live: Live; sessionID: string; proposal?: Proposal }) {
  const [room, setRoom] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  let restore: (() => void) | undefined;
  onCleanup(() => restore?.());
  let scroll: ScrollBoxRenderable | undefined;
  props.context.keymap.layer(() => ({
    mode: "form",
    enabled: !!props.proposal,
    commands: [
      { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
      { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
    ],
  }));
  const shown = createMemo(() => (props.proposal ? undefined : props.live.shown(props.sessionID)));
  const tones = createMemo(() => palette(props.context.theme, props.context.themeMode));
  const frame = spinner(() => Object.values(shown()?.progress.phases ?? {}).includes("running"));
  const content = createMemo(() => {
    if (props.proposal) return styled(review(props.proposal), tones());
    const current = shown();
    if (!current || room() <= 0) return;
    const rows = card(current.workflow, room(), { ...current.progress, frame: frame() });
    return styled(rows, tones());
  });

  return (
    <box
      position="absolute"
      bottom="100%"
      left={0}
      width="100%"
      height={height()}
      zIndex={10}
      backgroundColor={props.context.theme.background.base}
      renderBefore={function (this: BoxRenderable) {
        const below = this.parent;
        if (!below) return;
        setHeight(Math.max(0, below.y - top(below)));
        restore ??= hide(this);
      }}
      onSizeChange={function () {
        setRoom(Math.trunc(this.width));
      }}
    >
      <Show
        when={content()}
        fallback={
          <text fg={props.context.theme.text.muted} wrapMode="none">
            No active workflow in this session.
          </text>
        }
      >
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
              wrapMode={props.proposal ? "word" : "none"}
            />
          </scrollbox>
        )}
      </Show>
      <Show when={props.proposal}>
        <text fg={props.context.theme.text.muted} flexShrink={0}>
          PgUp/PgDn scroll · 3 requests changes
        </text>
      </Show>
    </box>
  );
}
