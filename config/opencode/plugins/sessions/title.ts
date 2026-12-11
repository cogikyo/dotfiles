import type { RGBA, TextNodeRenderable } from "@opentui/core";
import { colors } from "../statusline/palette.ts";
import { glyph, parked, tone, type Park } from "./park.ts";
import { tag } from "./tags.ts";

export type TitleSession = {
  readonly parentID?: string | null;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
};

export type TitleTextNode<Child = TextNodeRenderable> = {
  children: (string | Child)[];
  add(obj: string, index?: number): number;
  replace(obj: string, index: number): void;
};

export type TitleNode<Child = TextNodeRenderable> = {
  readonly isDestroyed: boolean;
  fg: RGBA;
  readonly textNode: TitleTextNode<Child>;
};

export function active(session?: TitleSession): Park | undefined {
  if (!session || session.parentID || tag(session.title)?.state) return undefined;
  return parked(session.metadata);
}

function strip<Child>(textNode: TitleTextNode<Child>, prefix: string) {
  const children = textNode.children;
  if (children[0] === prefix) {
    textNode.children = children.slice(1);
    return;
  }
  const index = children.indexOf(prefix);
  if (index > 0) {
    textNode.children = [...children.slice(0, index), ...children.slice(index + 1)];
  }
}

function put<Child>(textNode: TitleTextNode<Child>, prev: string | undefined, next: string) {
  const children = textNode.children;
  if (prev && children[0] === prev) {
    if (prev !== next) textNode.replace(next, 0);
    return;
  }
  if (prev) strip(textNode, prev);
  textNode.add(next, 0);
}

export function styler<Child = TextNodeRenderable>() {
  let prefix: string | undefined;

  const clear = (node: TitleNode<Child> | undefined, base: RGBA) => {
    if (!prefix) return;
    const prev = prefix;
    prefix = undefined;
    if (!node || node.isDestroyed) return;
    strip(node.textNode, prev);
    node.fg = base;
  };

  const apply = (node: TitleNode<Child> | undefined, park: Park | undefined, base: RGBA) => {
    if (!node || node.isDestroyed) return;
    if (!park) {
      clear(node, base);
      return;
    }
    const next = `${glyph(park.wake)} `;
    put(node.textNode, prefix, next);
    prefix = next;
    node.fg = colors[tone[park.wake.kind]];
  };

  return { apply, clear };
}
