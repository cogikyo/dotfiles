import type { BaseRenderable, TextRenderable } from "@opentui/core";

const REACH = 8;

function isTitle(node: BaseRenderable): node is TextRenderable {
  return "textAlign" in node && "_rename" in node && "pendingTitle" in node;
}

function descendant(node: BaseRenderable, depth: number): TextRenderable | undefined {
  if (isTitle(node)) return node;
  if (depth === 0) return undefined;
  for (const child of node.getChildren()) {
    const found = descendant(child, depth - 1);
    if (found) return found;
  }
  return undefined;
}

export function title(anchor: BaseRenderable) {
  let from = anchor;
  for (let at = anchor.parent, step = 0; at && step < REACH; from = at, at = at.parent, step++) {
    for (const child of at.getChildren()) {
      if (child === from) continue;
      const found = descendant(child, 2);
      if (found) return found;
    }
  }
  return undefined;
}
