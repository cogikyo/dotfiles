import { TextAttributes, type RGBA, type TextNodeRenderable } from "@opentui/core";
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
  add(obj: string | Child, index?: number): number;
  replace(obj: string | Child, index: number): void;
};

export type TitleNode<Child = TextNodeRenderable> = {
  readonly isDestroyed: boolean;
  fg: RGBA;
  attributes: number;
  readonly textNode: TitleTextNode<Child>;
};

/** How the title shows its role; a park's color wins over `fg`. */
export type TitleRole<Child = TextNodeRenderable> = {
  readonly suffix?: Child;
  readonly fg?: RGBA;
  readonly italic?: boolean;
};

export function active(session?: TitleSession): Park | undefined {
  if (!session || session.parentID || tag(session.title)?.state) return undefined;
  return parked(session.metadata);
}

function put<Child>(
  textNode: TitleTextNode<Child>,
  prev: string | Child | undefined,
  next: string | Child | undefined,
  end = false,
) {
  const children = textNode.children;
  const index = prev ? children.indexOf(prev) : -1;
  if (index >= 0 && next && index === (end ? children.length - 1 : 0)) {
    if (prev !== next) textNode.replace(next, index);
    return;
  }
  if (index >= 0) textNode.children = children.toSpliced(index, 1);
  if (next) textNode.add(next, end ? undefined : 0);
}

export function styler<Child = TextNodeRenderable>() {
  let prefix: string | undefined;
  let suffix: Child | undefined;
  let tinted = false;

  const apply = (
    node: TitleNode<Child> | undefined,
    park: Park | undefined,
    base: RGBA,
    role: TitleRole<Child> = {},
  ) => {
    if (!node || node.isDestroyed) return;
    const start = park && `${glyph(park.wake)} `;
    put(node.textNode, prefix, start);
    put(node.textNode, suffix, role.suffix, true);
    const tint = park ? colors[tone[park.wake.kind]] : role.fg;
    if (tint || tinted) node.fg = tint ?? base;
    const { ITALIC } = TextAttributes;
    const attributes = role.italic ? node.attributes | ITALIC : node.attributes & ~ITALIC;
    if (attributes !== node.attributes) node.attributes = attributes;
    prefix = start;
    suffix = role.suffix;
    tinted = !!tint;
  };

  return { apply, clear: (node: TitleNode<Child> | undefined, base: RGBA) => apply(node, undefined, base) };
}
