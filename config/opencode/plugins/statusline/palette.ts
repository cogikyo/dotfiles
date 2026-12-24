import { RGBA } from "@opentui/core";

export const colors = {
  blue: RGBA.fromHex("#7492ef"),
  brightBlue: RGBA.fromHex("#9db2f4"),
  green: RGBA.fromHex("#95cb79"),
  brightGreen: RGBA.fromHex("#9fd883"),
  yellow: RGBA.fromHex("#f5c069"),
  brightYellow: RGBA.fromHex("#f5d599"),
  orange: RGBA.fromHex("#f8b486"),
  red: RGBA.fromHex("#f08898"),
  ruby: RGBA.fromHex("#f07a88"),
  brightRed: RGBA.fromHex("#f29ca9"),
  scarlet: RGBA.fromHex("#ff6259"),
  rose: RGBA.fromHex("#dba0ae"),
  magenta: RGBA.fromHex("#b29ae8"),
  pink: RGBA.fromHex("#ea76c0"),
  sky: RGBA.fromHex("#7cc5ef"),
  aqua: RGBA.fromHex("#75e6d5"),
  steel: RGBA.fromHex("#90a4c7"),
  slate: RGBA.fromHex("#7690b9"),
  muted: RGBA.fromHex("#7b7fb0"),
} as const;

export const roles: Partial<Record<string, RGBA>> = {
  build: RGBA.fromHex("#6380ec"),
  review: colors.red,
  verify: RGBA.fromHex("#5fc976"),
  scout: RGBA.fromHex("#90d1f5"),
};

const percents = [15, 30, 45, 60, 70, 80, 90, 95];

const ramp = [
  colors.blue,
  colors.brightBlue,
  colors.green,
  colors.brightGreen,
  colors.brightYellow,
  colors.yellow,
  colors.red,
  colors.brightRed,
  colors.pink,
];

export function tier(value: number, steps: readonly number[] = percents) {
  const index = steps.findIndex((step) => value < step);
  return index === -1 ? steps.length : index;
}

export function pressure(value: number, steps?: readonly number[]) {
  return ramp[tier(value, steps)];
}
