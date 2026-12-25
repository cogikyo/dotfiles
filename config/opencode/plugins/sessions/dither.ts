import { RGBA } from "@opentui/core";
import { colors } from "../statusline/palette.ts";
import { mix } from "../statusline/working.tsx";
import type { Role } from "./roles.ts";

type Look = {
  /** The letters of the title that take `color`. */
  readonly lit: RegExp;
  readonly color: RGBA;
  readonly dots: RGBA;
  readonly at: (x: number, y: number) => boolean;
};

/** How a title shows its role. Contributors stay plain, and a title without a role is italic. */
export const looks: Partial<Record<Role, Look>> = {
  // Peaks.
  owner: {
    lit: /^./u,
    color: colors.orange,
    dots: RGBA.fromHex("#eb905d"),
    at: (x, y) => 3 - y <= Math.min(x % 8, 7 - (x % 8)),
  },
  // Lines that split and rejoin.
  coordinator: {
    lit: /PM$/,
    color: colors.sky,
    dots: colors.sky,
    at: (x, y) => {
      const step = x % 10;
      if (step === 3 || step === 9) return true;
      return step < 3 === (y === 1 || y === 2);
    },
  },
  // Rings, side by side.
  ongoing: {
    lit: /^.+$/u,
    color: colors.blue,
    dots: colors.blue,
    at: (x, y) => (x % 4 === 0 || x % 4 === 3) === (y === 1 || y === 2),
  },
};

// A braille cell is two dots wide and four tall.
const bits = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

const bayer = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

const LEAST = 4;

/** One braille character per cell, thinning out and fading into `ground`. */
export function dither({ at }: Look, cells: number, tone: RGBA, ground: RGBA) {
  if (cells < LEAST) return [];
  const from = mix(tone, ground, 0.3);
  return Array.from({ length: cells }, (_, cell) => {
    let code = 0x2800;
    bits.forEach((row, y) =>
      row.forEach((bit, side) => {
        const x = cell * 2 + side;
        const density = 1 - Math.max(0, x / (cells * 2) - 0.4) / 0.75;
        if (at(x, y) && density > (bayer[y][x % 4] + 0.5) / 16) code |= bit;
      }),
    );
    return { text: String.fromCodePoint(code), fg: mix(from, ground, (cell / cells) * 0.75) };
  });
}
