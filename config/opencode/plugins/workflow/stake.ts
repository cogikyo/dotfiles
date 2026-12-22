import type { Row, Segment } from "./style.ts";

export const stakes = ["focus", "draft", "land", "ship"] as const;
export type Stake = (typeof stakes)[number];

export const looks = {
  focus: { label: "Focus", action: "Lock in", glyph: "\u{f0349}", hue: ["brt", 100] },
  draft: { label: "Draft", action: "Build it", glyph: "\u{f040}", hue: ["blue", 300] },
  land: { label: "Land", action: "Land it", glyph: "\u{f05d4}", hue: ["green", 300] },
  ship: { label: "Ship", action: "Ship it", glyph: "\u{f21a}", hue: ["red", 400] },
} as const satisfies Record<Stake, { label: string; action: string; glyph: string; hue: readonly [string, number] }>;

export function sigil(stake: Stake) {
  return `${looks[stake].glyph}  `;
}

export function emblem(stake: Stake, was?: Stake): Row {
  const mark: Segment = { text: sigil(stake), tone: stake };
  return was ? [{ text: sigil(was), tone: was, dim: true }, { text: "→ ", tone: "muted" }, mark] : [mark];
}
