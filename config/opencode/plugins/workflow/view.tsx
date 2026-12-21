import type { Plugin } from "@opencode/plugin/tui";
import type { BoxRenderable, Renderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import { Schema } from "effect";
import { createMemo, createRenderEffect, createSignal, onCleanup, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { locate } from "../byline/scroll.ts";
import { spinner } from "../context/section.tsx";
import { activeForm, type Native } from "../question/native.ts";
import { NativeActions } from "../question/return.tsx";
import { card, proposal } from "./card.ts";
import { INTERRUPTED_NOTICE } from "./offer.ts";
import { Proposal } from "./rpc.ts";
import type { Live } from "./live.ts";
import { palette, styled } from "./style.ts";

type Context = Plugin.Context;
type Review = ReturnType<Live["review"]>;

export type View = ReturnType<typeof view>;

const pane = "session-pane";
const stored = Symbol("stored");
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
      const active = createMemo(() => {
        const next = offer();
        return next && shown[input.sessionID] === next.id ? next : undefined;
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
            when={active()}
            keyed
            fallback={
              <Show when={!offer() && overlayOpen()}>
                <Card context={context} live={live} sessionID={input.sessionID} review={review} />
              </Show>
            }
          >
            {(next) => <Card context={context} live={live} sessionID={input.sessionID} proposal={next} />}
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

function Card(props: { context: Context; live: Live; sessionID: string; proposal?: Proposal; review?: Review }) {
  const [room, setRoom] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  let restore: (() => void) | undefined;
  onCleanup(() => restore?.());
  let scroll: ScrollBoxRenderable | undefined;
  if (props.proposal)
    props.context.keymap.layer(() => ({
      mode: "form",
      commands: [
        { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
        { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
      ],
    }));
  const shown = createMemo(() => (props.proposal ? undefined : props.live.shown(props.sessionID)));
  const tones = createMemo(() => palette(props.context.theme, props.context.themeMode));
  const frame = spinner(() => Object.values(shown()?.progress.phases ?? {}).includes("running"));
  const content = createMemo(() => {
    if (room() <= 0) return;
    if (props.proposal) return styled(proposal(props.proposal, room()), tones());
    const current = shown();
    if (!current) return;
    return styled(card(current.workflow, room(), { ...current.progress, frame: frame() }), tones());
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
        if (room() <= 0 && this.width > 0) setRoom(Math.trunc(this.width));
        setHeight(Math.max(0, below.y - top(below)));
        restore ??= hide(this);
      }}
      onSizeChange={function () {
        setRoom(Math.trunc(this.width));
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
    </box>
  );
}
