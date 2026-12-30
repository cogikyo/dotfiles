import {
  CliRenderEvents,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  type KeyEvent,
  type Renderable,
} from "@opentui/core";
import { createSignal, onCleanup } from "solid-js";
import type { Context } from "./source.ts";

function scroller(node: Renderable) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (parent instanceof ScrollBoxRenderable) return parent;
}

const navigation = (event: KeyEvent) =>
  ["home", "end", "up", "down", "pageup", "pagedown"].includes(event.name) ||
  (event.ctrl && ["n", "p"].includes(event.name));

function scroll(node: Renderable, reveal: () => void) {
  let box: ScrollBoxRenderable | undefined;
  const changed = () => {
    if (box && (box.scrollTop === 0 || box.scrollTop + box.height === box.scrollHeight)) queueMicrotask(reveal);
  };
  queueMicrotask(() => {
    if (node.isDestroyed) return;
    box = scroller(node);
    box?.verticalScrollBar.on("change", changed);
  });
  onCleanup(() => box?.verticalScrollBar.off("change", changed));
}

export function search({ renderer, keymap }: Context, recent: boolean, reset: () => void) {
  const [active, setActive] = createSignal(false);
  const [full, setFull] = createSignal(recent);
  let moved = false;
  const reveal = () => setFull(true);
  let input: InputRenderable | undefined;
  let selected: Renderable | undefined;
  let pending = false;
  const flush = () => {
    if (!pending || !input?.value || input.isDestroyed) return;
    setActive(true);
    if (!selected || selected.isDestroyed) return;
    pending = false;
    keymap.dispatch("dialog.select.home");
  };
  const highlight = (node: Renderable) => {
    selected = node;
    if (pending) queueMicrotask(flush);
    if (active() || moved) queueMicrotask(follow);
    if (!active() && !full()) scroll(node, reveal);
  };
  function follow() {
    if (selected && !selected.isDestroyed) scroller(selected)?.scrollChildIntoView(selected);
  }
  const cleared = (query: string) => {
    if (query) return;
    moved = false;
    reset();
    setActive(false);
  };
  const typed = (query: string) => {
    pending = !!query;
    if (pending) queueMicrotask(flush);
  };
  const detach = () => {
    input?.off(InputRenderableEvents.INPUT, cleared);
    input?.off(InputRenderableEvents.INPUT, typed);
    input = undefined;
    pending = false;
  };
  const attach = (focused: Renderable | null) => {
    if (input === focused || !(focused instanceof InputRenderable)) return;
    if (input) moved = true;
    detach();
    input = focused;
    setActive(!!input.value);
    input.prependListener(InputRenderableEvents.INPUT, cleared);
    input.on(InputRenderableEvents.INPUT, typed);
  };
  const jump = (event: KeyEvent) => {
    if (event.ctrl || event.name.length > 1) flush();
    if (!navigation(event)) return;
    moved = true;
    if (full() || active()) return;
    reveal();
    queueMicrotask(follow);
  };
  renderer.keyInput.prependListener("keypress", jump);
  renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, attach);
  onCleanup(() => {
    renderer.keyInput.off("keypress", jump);
    renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, attach);
    detach();
  });
  return { active, full, moved: () => moved, highlight };
}
