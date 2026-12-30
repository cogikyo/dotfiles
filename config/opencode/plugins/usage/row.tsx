import type { ColorInput } from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";
import { createSignal, For } from "solid-js";
import type { ResetKind } from "./types.ts";
import { displayResets, type UsageView } from "./view.ts";

export const BAR_WIDTH = 10;
export const DURATION_WIDTH = 7;
export const PERCENT_WIDTH = 3;
export const DASH = "--";
const EXACT_WIDTH = 10;
const LEAD_WIDTH = PERCENT_WIDTH + BAR_WIDTH + 2;
const RESET_LABEL = "R";

export type Cell = { char: string; fg: ColorInput };

export function Row(props: {
  context: Plugin.Context;
  label: string;
  percent: string;
  percentColor: ColorInput;
  bar: readonly Cell[];
  duration: string;
  exact: string;
  hover?: { duration: string; exact: string; color: ColorInput };
}) {
  const muted = () => props.context.theme.text.muted;
  const [hovered, setHovered] = createSignal(false);
  const shown = () => (hovered() && props.hover) || { duration: props.duration, exact: props.exact, color: muted() };
  const exactWidth = () =>
    props.hover ? Math.max(EXACT_WIDTH, props.exact.length, props.hover.exact.length) : props.exact.length;
  const over = () => setHovered(true);
  const out = () => setHovered(false);
  return (
    <box flexDirection="row" gap={0}>
      <text selectable={false} fg={muted()}>
        {props.label.padEnd(2, " ")}
      </text>
      <text selectable={false} fg={props.percentColor}>{`${props.percent} `}</text>
      <For each={runs(props.bar)}>
        {(run) => (
          <text selectable={false} fg={run.fg}>
            {run.text}
          </text>
        )}
      </For>
      <text selectable={false} fg={shown().color} onMouseOver={over} onMouseOut={out}>
        {` ${shown().duration.padStart(DURATION_WIDTH, " ")} `}
      </text>
      <box flexGrow={1} />
      <text selectable={false} fg={shown().color} onMouseOver={over} onMouseOut={out}>
        {shown().exact.padStart(exactWidth(), " ")}
      </text>
    </box>
  );
}

function runs(cells: readonly Cell[]) {
  const out: { text: string; fg: ColorInput }[] = [];
  for (const { char, fg } of cells) {
    const last = out.at(-1);
    if (last?.fg === fg) last.text += char;
    else out.push({ text: char, fg });
  }
  return out;
}

export type HeldRow = { lead: string; warn: boolean; duration: string; exact: string };

export function Held(props: { context: Plugin.Context; row: HeldRow }) {
  const theme = () => props.context.theme;
  const muted = () => theme().text.muted;
  return (
    <box flexDirection="row" gap={0}>
      <text selectable={false} fg={muted()}>
        {RESET_LABEL.padEnd(2, " ")}
      </text>
      <text
        selectable={false}
        wrapMode="none"
        fg={props.row.warn ? theme().text.feedback.warning.base : theme().text.base}
      >
        {props.row.lead.padEnd(LEAD_WIDTH, " ")}
      </text>
      <text selectable={false} fg={muted()}>{`${props.row.duration.padStart(DURATION_WIDTH, " ")} `}</text>
      <box flexGrow={1} />
      <text selectable={false} fg={muted()}>
        {props.row.exact.padStart(EXACT_WIDTH, " ")}
      </text>
    </box>
  );
}

export function heldRow(provider: Pick<UsageView, "id" | "windows" | "resets">, now: number): HeldRow | undefined {
  const resets = displayResets(provider, now);
  if (!resets) return undefined;
  if (resets.note) return { lead: resets.note, warn: true, duration: "", exact: "" };
  const counts = new Map<ResetKind, number>();
  for (const { kind, count } of resets.held) counts.set(kind, (counts.get(kind) ?? 0) + count);
  const lead = [...counts].map(([kind, count]) => `${count} ${kind}`).join(" ");
  const soonest = resets.held[0].expiresAt;
  return { lead, warn: false, ...(soonest ? formatReset(soonest, now) : { duration: "", exact: "" }) };
}

export function formatReset(resetAt: string, now: number) {
  const resetDate = new Date(resetAt);
  const ms = resetDate.getTime() - now;
  if (!Number.isFinite(ms)) return { duration: DASH, exact: DASH };
  if (ms <= 0) return { duration: "now", exact: "now" };

  const totalMinutes = Math.ceil(ms / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const duration =
    days > 0
      ? `${days}d ${String(hours).padStart(2, "0")}h`
      : hours > 0
        ? `${hours}h ${String(minutes).padStart(2, "0")}m`
        : `${String(minutes).padStart(2, "0")}m`;

  const sameDay = resetDate.toDateString() === new Date(now).toDateString();
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }).format(
    resetDate,
  );
  const date = `${resetDate.getMonth() + 1}/${String(resetDate.getDate()).padStart(2, "0")}`;
  return { duration, exact: sameDay ? time : `${date} ${time}` };
}
