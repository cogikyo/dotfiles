import { StyledText, TextAttributes, type RGBA, type TextChunk } from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";
import { glyphs } from "../lanes/label.ts";
import { chunk, type Span } from "../question/inline.ts";
import { colors, roles } from "../statusline/palette.ts";
import type { Owner, Role } from "./parse.ts";
import type { Phase } from "./progress.ts";
import { looks, type Stake } from "./stake.ts";

export type Tone =
  | Role
  | Stake
  | "accent"
  | "link"
  | "text"
  | "muted"
  | "error"
  | "success"
  | "yellow"
  | "orange"
  | "magenta"
  | "sky"
  | "card";

export type Segment = Span & { tone: Tone; bg?: Tone; dim?: boolean };

export type Row = Segment[];

const icons = { self: "◇", gate: "◆", you: "\u{f007}" } as const;

export function ink(owner: Owner): Omit<Segment, "text"> {
  switch (owner.kind) {
    case "self":
      return { tone: "muted" };
    case "gate":
      return { tone: "orange" };
    case "you":
      return { tone: "yellow" };
    case "lane":
      return owner.lane ? { tone: owner.role ?? "muted", bold: true } : { tone: owner.role ?? "muted", italic: true };
  }
}

export function icon(owner: Owner) {
  if (owner.kind !== "lane") return icons[owner.kind];
  if (!owner.role) return "?";
  const glyph = glyphs(`${owner.role}/${owner.scope}`);
  return glyph.scope ?? glyph.role ?? "?";
}

export const shades: Record<Phase, Tone> = {
  done: "success",
  skipped: "muted",
  failed: "error",
  running: "sky",
  returned: "yellow",
  ready: "accent",
  waiting: "muted",
};

export function pill(text: string, tone: Tone): Segment[] {
  return [{ text: ` ${text} `, tone: "card", bg: tone, bold: true }];
}

export function palette(theme: Plugin.Context["theme"], mode: Plugin.Context["themeMode"]): Record<Tone, RGBA> {
  const role = (name: Role) => roles[name] ?? theme.text.muted;
  // The theme types only accent, interactive, and neutral hues; read `purple` by name when it exists, as accent did on 2.3.2.
  const hues: Partial<Record<string, typeof theme.hue.accent>> = theme.hue;
  const stake = (name: Stake) => {
    const [ramp, step] = looks[name].hue;
    return (hues[ramp] ?? theme.hue.accent)[step];
  };
  return {
    accent: (hues.purple ?? theme.hue.accent)[mode === "light" ? 300 : 200],
    link: theme.hue.interactive[mode === "light" ? 300 : 200],
    text: theme.text.base,
    muted: theme.text.muted,
    error: theme.text.feedback.error.base,
    success: theme.text.feedback.success.base,
    yellow: colors.yellow,
    orange: colors.orange,
    magenta: colors.magenta,
    sky: colors.sky,
    card: theme.background.raised.base,
    build: role("build"),
    review: role("review"),
    scout: role("scout"),
    verify: role("verify"),
    focus: stake("focus"),
    draft: stake("draft"),
    land: stake("land"),
    ship: stake("ship"),
  };
}

export function styled(rows: readonly Row[], tones: Record<Tone, RGBA>) {
  return new StyledText(
    rows.flatMap((row, index): TextChunk[] => [
      ...(index ? [{ __isChunk: true as const, text: "\n" }] : []),
      ...row.map((segment) => {
        const part = chunk(segment, tones[segment.tone], tones.link);
        if (segment.bg) part.bg = tones[segment.bg];
        if (segment.dim) part.attributes = (part.attributes ?? 0) | TextAttributes.DIM;
        return part;
      }),
    ]),
  );
}
