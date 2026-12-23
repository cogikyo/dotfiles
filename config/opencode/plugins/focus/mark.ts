import type { Plugin } from "@opencode/plugin/tui";
import { OptimizedBuffer } from "@opentui/core";
import { edge, glyph } from "../statusline/delivery.tsx";
import type { Painter } from "../statusline/pace.tsx";
import { cell, type Prompt } from "../statusline/prompt.ts";

type Context = Plugin.Context;

const icon = "\u{f0349}";
const span = Bun.stringWidth(glyph.steer);
const gap = 2;

function hue(theme: Context["theme"]) {
  const hues: Partial<Record<string, typeof theme.hue.accent>> = theme.hue;
  return (hues.brt ?? theme.hue.accent)[100];
}

export function mark(context: Context, { editor }: Prompt, source: string | undefined): Painter {
  const { renderer } = context;
  const name = source && `from ${source}`;
  let sample: OptimizedBuffer | undefined;
  let steer = 0;

  return {
    draw(buffer) {
      // Render the steer glyph once to learn the code the buffer stores for it, so the mark overwrites that icon and nothing else.
      if (!sample) {
        sample = OptimizedBuffer.create(span, 1, renderer.widthMethod, { owner: renderer.nativeScene });
        sample.drawText(glyph.steer, 0, 0, hue(context.theme));
        steer = sample.withBuffers((cells) => cells.char[0] ?? 0);
      }
      const x = editor.screenX + editor.width - span;
      const y = editor.screenY;
      const from = edge(editor);
      const clear = (start: number) => {
        for (let column = start; column < x; column++) if (cell(buffer, column, y) !== undefined) return false;
        return start >= editor.screenX;
      };
      if (y < 0 || x >= buffer.width || y >= buffer.height || !clear(from)) return true;
      const code = buffer.buffers.char[y * buffer.width + x] ?? 0;
      if (code !== 0 && code !== 32 && code !== steer) return true;
      buffer.drawText(icon, x, y, hue(context.theme));
      const start = name ? x - gap - Bun.stringWidth(name) : x;
      if (name && clear(start - gap)) buffer.drawText(name, start, y, context.theme.text.muted);
      return true;
    },
    close: () => sample?.destroy(),
  };
}
