import type { RGBA } from "@opentui/core";
import { colors } from "../statusline/palette.ts";
import type { Level } from "./mail.ts";

type Look = {
  readonly tone: RGBA;
  readonly glyph: string;
  readonly fill: number;
  readonly bold: boolean;
};

export const looks: Record<Level, Look> = {
  urgent: { tone: colors.ruby, glyph: "\u{f06cf}", fill: 0.1, bold: true },
  important: { tone: colors.aqua, glyph: "\uf52b", fill: 0.1, bold: true },
  standard: { tone: colors.steel, glyph: "\u{f01ee}", fill: 0.07, bold: false },
  update: { tone: colors.slate, glyph: "\u{f01f0}", fill: 0, bold: false },
};
