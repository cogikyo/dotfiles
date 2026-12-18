import { kinds, lead, total, type Attention, type Kind } from "./pending.ts";
import { requestMarks } from "./rows.tsx";

const MANY = "\u{f0cb2}";

function badge(count: number) {
  if (count < 2) return;
  return count > 9 ? MANY : String.fromCodePoint(0xf0ca0 + 2 * (count - 1));
}

function headline({ variants }: Attention, kind: Kind) {
  if (kind === "publish") return variants.join(", ") || requestMarks.publish.name;
  if (kind === "workflow") return requestMarks.workflow.name;
  if (kind === "park") return "Review park";
  if (kind === "stop") return requestMarks.stop.name;
}

export function summary(found: Attention | undefined, filter?: Kind, open = false) {
  const first = lead(found, filter);
  if (!found || !first) return { first };
  const count = badge(total(found));
  return {
    first,
    label: headline(found, first),
    badge: count,
    details: open && count ? reveal(found, first) : undefined,
  };
}

function reveal(found: Attention, first: Kind) {
  return [first, ...kinds.filter((kind) => kind !== first)].flatMap((kind) => {
    const count = found.counts[kind];
    if (!count) return [];
    const mark = requestMarks[kind];
    const text = headline(found, kind) ?? (count > 1 ? `${count} ${mark.name.toLowerCase()}s` : mark.name);
    return [`${mark.glyph} ${text}`];
  });
}

export const words = ({ counts, variants }: Attention) =>
  [...kinds.filter((kind) => counts[kind]).map((kind) => requestMarks[kind].name), ...variants].join(" ").toLowerCase();

export const cycle = (present: readonly Kind[], shown?: Kind) =>
  shown === undefined ? present[0] : present.find((kind) => kinds.indexOf(kind) > kinds.indexOf(shown));
