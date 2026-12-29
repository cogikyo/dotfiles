import { clip } from "../byline/notice.ts";
import { family } from "../lanes/label.ts";
import { inline } from "../question/inline.ts";
import { draw, type Graph } from "./graph.ts";
import {
  plain,
  roles,
  shipped,
  tagline,
  topic,
  type Detail,
  type Line,
  type Owner,
  type Step,
  type Workflow,
} from "./parse.ts";
import type { Proposal } from "./rpc.ts";
import { complete, symbols, type Progress } from "./progress.ts";
import { emblem } from "./stake.ts";
import { entries, type Diff } from "./state.ts";
import { icon, ink, pill, shades, type Row, type Segment } from "./style.ts";

type Scene = {
  steps: readonly Step[];
  digits: number;
  names: number;
  graph?: Graph;
  progress?: Progress;
  exact: boolean;
};

type Section = { lead: Row; badge: Row; title: Row; right: Row; notes: Row[] };

const brain = "\u{f09d1}";
const box: Segment = { text: "☐ ", tone: "muted" };
const watch: Segment = { text: "◎ ", tone: "orange" };
const checked: Segment = { text: "☑ ", tone: "success" };
const seen: Segment = { text: "◉ ", tone: "success" };
const gap = 2;
const minTitle = 20;

function prose(text: string, style: Omit<Segment, "text"> = { tone: "text" }): Row {
  return inline(text, "literal").map((part) => Object.assign({}, style, part));
}

const linked = (row: Row) => row.some(({ link }) => link);

export function closed(offer: Proposal, width: number): Row[] {
  if (width <= 0) return [];
  const tag = tagline(offer.card.title);
  const rev: Row = offer.base ? [{ text: `rev ${offer.base + 1}`, tone: "muted" }] : [];
  const rows = banner(offer, rev, width);
  if (!tag) return rows;
  const line = prose(tag);
  return rows.concat(linked(line) ? wrapRow(line, width) : [fit(line, width)]);
}

export function proposal(offer: Proposal, width: number): Row[] {
  if (width <= 0) return [];
  const flow = fromProposal(offer);
  const rev: Row = [
    { text: `rev ${offer.base + 1}`, tone: "muted" },
    { text: " · pending", tone: "yellow" },
  ];
  const head = banner(offer, rev, width);
  for (const paragraph of [tagline(flow.title), flow.summary ?? ""]) head.push(...wrapRow(prose(paragraph), width));
  const body = plan(flow.steps, width, undefined, true);
  return head.length && body.length ? [...head, [], ...body] : [...head, ...body];
}

export function card(flow: Workflow, width: number, progress?: Progress): Row[] {
  const { stake } = flow;
  const head: Row[] = flow.errors.map(({ line, message }) => [{ text: `✗ line ${line}: ${message}`, tone: "error" }]);
  const title = stake
    ? [...emblem(stake), ...prose(topic(flow.title), { tone: stake, bold: true })]
    : headline(flow.title, { tone: "accent", bold: true });
  if (flow.title) head.push(...(progress ? heading(title, flow.steps, progress, width) : [title]));
  const tag = stake && tagline(flow.title);
  if (tag) head.push(prose(tag));
  head.push(...wrapRow(prose(flow.summary ?? ""), width));
  if (progress?.diff) head.push(...(head.length ? [[]] : []), ...revision(progress.diff));
  const body = plan(flow.steps, width, progress, false);
  const rows = head.length && body.length ? [...head, [], ...body] : [...head, ...body];
  return rows.flatMap((row) => (linked(row) && span(row) > width ? wrapRow(row, width) : [fit(row, width)]));
}

function banner({ card: { title, stake, errors = [] }, was }: Proposal, right: Row, width: number): Row[] {
  const rows = errors.flatMap(({ line, message }) =>
    wrapRow([{ text: `✗ line ${line}: ${message}`, tone: "error" }], width),
  );
  if (!title) return rows;
  const lead = stake ? emblem(stake, was) : [];
  const [first = [], ...rest] = wrapRow(
    prose(topic(title), { tone: stake ?? "accent", bold: true }),
    width - span(lead),
    width,
  );
  const lines = [lead.concat(first), ...rest];
  if (right.length) {
    const last = lines.pop()!;
    if (span(last) + gap + span(right) <= width)
      lines.push(last.concat(spaces(width - span(last) - span(right)), right));
    else lines.push(last, ...wrapRow(right, width));
  }
  return [...rows, ...lines];
}

function fromProposal({ card: draft, seats }: Proposal): Workflow {
  const byStep = new Map(seats.map((seat) => [seat.n, seat]));
  return {
    title: draft.title,
    stake: draft.stake,
    summary: draft.summary,
    errors: draft.errors ? [...draft.errors] : [],
    steps: draft.steps.map((step): Step => {
      let item = 0;
      const seat = byStep.get(step.n);
      const kind = plain.find((name) => name === step.owner);
      const owner: Owner = kind
        ? { kind }
        : {
            kind: "lane",
            role: roles.find((name) => name === step.owner),
            scope: step.scope ?? "",
            lane: step.lane,
            model: seat ? `${seat.provider_id}/${seat.model_id}` : step.model,
            variant: seat ? seat.variant : step.effort,
          };
      const details = step.details.map(({ kind: type, text }): Detail =>
        type === "item" ? { kind: "item", n: ++item, text } : { kind: type, text },
      );
      const repair = step.repair && { to: [...step.repair.to], max: step.repair.max };
      return { n: step.n, line: 0, owner, headline: step.headline, after: [...step.after], details, repair };
    }),
  };
}

function heading(title: Row, steps: readonly Step[], progress: Progress, width: number): Row[] {
  const { rev, phases: states } = progress;
  const right: Row = [{ text: `rev ${rev} · ${complete(states)}/${steps.length}`, tone: "muted" }];
  if (span(right) + gap >= width) return [title];
  if (linked(title) && span(title) + gap + span(right) > width) return [title, right];
  return [opening({ lead: [], badge: [], title, right }, width)];
}

function revision(diff: Diff): Row[] {
  const rows = entries(diff).map(({ label, text }) => {
    const lead: Row = [{ text: `  ${label} `, tone: "muted" }];
    return lead.concat(prose(text));
  });
  return [
    [
      { text: "↻ ", tone: "orange" },
      { text: `revised from rev ${diff.from}${rows.length ? "" : " with no step changes"}`, tone: "muted" },
    ],
    ...rows,
  ];
}

function plan(list: readonly Step[], width: number, progress: Progress | undefined, exact: boolean): Row[] {
  if (!list.length) return [];
  const graph = draw(list, width, progress);
  const digits = Math.max(...list.map(({ n }) => String(n).length));
  const names = Math.max(...list.map(({ owner }) => Bun.stringWidth(scope(owner))));
  const scene: Scene = {
    steps: list,
    digits,
    names: names && digits + names + 5 < width ? names : 0,
    graph,
    progress,
    exact,
  };
  const sections = list.map((step, index) => section(step, index, scene));
  const wide = sections.every(({ lead, badge, right }) => {
    if (!right.length) return true;
    const needed = span(lead) + span(badge) + (exact ? minTitle : 1);
    return needed <= width - gap - span(right);
  });
  const rows = graph ? [...center(graph.rows, width), []] : [];
  for (const [index, part] of sections.entries()) {
    if (index) rows.push([]);
    rows.push(...sectionRows(part, wide, width, exact));
  }
  return rows;
}

function scope(owner: Owner) {
  return owner.kind === "lane" ? owner.scope : "";
}

function section(step: Step, index: number, scene: Scene): Section {
  const { tone, ...weight } = ink(step.owner);
  const { progress } = scene;
  const phase = progress && progress.phases[step.n];
  const name = scope(step.owner);
  const label = scene.names && name ? `${name} ` : "";
  const lead: Row = [
    ...(phase ? [{ text: `${phase === "running" ? progress.frame : symbols[phase]} `, tone: shades[phase] }] : []),
    { text: " ".repeat(scene.names && scene.names + 1 - Bun.stringWidth(label)), tone },
    { text: `${icon(step.owner)} `, tone },
    { text: label, tone },
    { text: String(step.n), tone: phase ? shades[phase] : tone, ...weight },
    { text: `${" ".repeat(scene.digits - String(step.n).length)}  `, tone },
  ];
  const gate = step.owner.kind === "gate";
  const ticks = progress?.ticks[step.n] ?? [];
  const notes = [
    ...(scene.graph
      ? undrawn(step, scene.graph, progress)
      : [...waits(step, scene.steps[index - 1]), ...repairs(step, progress)]),
    ...step.details.map((detail, at) =>
      shipped(detail)
        ? ship(detail, progress && (progress.goes?.find((go) => go.step === step.n && go.at === at) ?? "ask"))
        : detail.kind === "item" && ticks.includes(detail.n)
          ? mark(detail, gate ? seen : checked, "muted")
          : mark(detail, gate ? watch : box),
    ),
  ];
  const badge =
    step.owner.kind === "lane" && step.owner.lane ? [...pill(step.owner.lane, tone), { text: " ", tone }] : [];
  const right = side(step.owner, scene.exact);
  const style = {
    tone: step.owner.kind === "self" ? "text" : tone,
    bold: !weight.italic,
    italic: weight.italic,
  } as const;
  return { lead, badge, title: headline(step.headline, style), right, notes };
}

function side(owner: Owner, exact: boolean): Row {
  if (owner.kind !== "lane" || !owner.model) return [];
  const name = exact ? owner.model : family(owner.model);
  if (!name) return [];
  const thinking: Row = owner.variant
    ? [{ text: `${brain} ${owner.variant}  `, tone: "magenta" }]
    : exact
      ? [{ text: `${brain} default  `, tone: "muted" }]
      : [];
  return [...thinking, { text: name, ...ink(owner) }];
}

function wrappedHead(
  { lead, badge, title }: Pick<Section, "lead" | "badge" | "title">,
  seat: Row,
  indent: Row,
  width: number,
): Row[] {
  const bodyWidth = Math.max(1, width - span(lead));
  const firstRoom = seat.length ? Math.max(1, bodyWidth - gap - span(seat)) : bodyWidth;
  if (badge.length && span(badge) > firstRoom) {
    const badgeRows = wrapRow(badge.slice(0, -1), bodyWidth).map((line, i) => (i ? indent : lead).concat(line));
    return [...badgeRows, ...wrapRow(title, bodyWidth).map((line) => indent.concat(line))];
  }
  const titleLines = wrapRow(title, Math.max(1, firstRoom - span(badge)), firstRoom, badge.length > 0);
  const first = titleLines[0] ?? [];
  const left = lead.concat(first.length ? badge : badge.slice(0, -1), first);
  const head = seat.length ? left.concat(spaces(Math.max(1, width - span(left) - span(seat))), seat) : left;
  return [head, ...titleLines.slice(1).map((line) => indent.concat(line))];
}

function spaces(size: number): Row {
  return size > 0 ? [{ text: " ".repeat(size), tone: "muted" }] : [];
}

function sectionRows(part: Section, wide: boolean, width: number, exact: boolean): Row[] {
  const indentWidth = span(part.lead);
  const indent = spaces(indentWidth);
  const right = wide ? part.right : [];
  const rows =
    exact || linked(part.title) ? wrappedHead(part, right, indent, width) : [opening({ ...part, right }, width)];
  if (exact && !wide && part.right.length)
    rows.push(...wrappedSeat(part.right, indent, Math.max(1, width - indentWidth)));
  for (const note of part.notes) {
    if (exact || linked(note)) rows.push(...wrappedNote(note, indentWidth, width));
    else rows.push(indent.concat(note));
  }
  return rows;
}

function wrappedSeat(seat: Row, indent: Row, bodyWidth: number): Row[] {
  if (span(seat) <= bodyWidth) return [indent.concat(seat)];
  const [thinking, ...rest] = seat;
  if (thinking && rest.length) {
    const tight: Row = [{ ...thinking, text: `${thinking.text.trimEnd()} ` }, ...rest];
    if (span(tight) <= bodyWidth) return [indent.concat(tight)];
  }
  const lines = [
    ...(thinking ? wrapRow([{ ...thinking, text: thinking.text.trimEnd() }], bodyWidth) : []),
    ...wrapRow(rest, bodyWidth),
  ];
  return lines.map((line) => indent.concat(line));
}

function wrappedNote(note: Row, indentWidth: number, width: number): Row[] {
  const [first, ...rest] = note;
  const marked = first && /^[☐◎☑◉⚑↺⇠⑂⇡] /.test(first.text);
  const prefix: Row = marked ? [{ ...first, text: first.text.slice(0, 2) }] : [];
  const body: Row = marked ? [{ ...first, text: first.text.slice(2) }, ...rest] : note;
  const hang = span(prefix);
  const lines = wrapRow(body, Math.max(1, width - indentWidth - hang));
  const firstPad = spaces(indentWidth).concat(prefix);
  const nextPad = spaces(indentWidth + hang);
  return lines.length ? lines.map((line, i) => (i ? nextPad : firstPad).concat(line)) : [firstPad];
}

function same(a: Segment, b: Segment) {
  return (
    a.tone === b.tone &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.dim === b.dim &&
    a.link === b.link
  );
}

function push(row: Row, segment: Segment) {
  if (!segment.text) return;
  const prev = row.at(-1);
  if (prev && same(prev, segment)) prev.text += segment.text;
  else row.push({ ...segment });
}

function tokenize(row: Row): Row[] {
  const words: Row[] = [];
  let word: Row = [];
  for (const { text, ...style } of row) {
    let start = 0;
    for (let i = 0; i <= text.length; i++) {
      if (i < text.length && !/\s/.test(text[i])) continue;
      if (i > start) push(word, { text: text.slice(start, i), ...style });
      if (i < text.length && word.length) {
        words.push(word);
        word = [];
      }
      start = i + 1;
    }
  }
  if (word.length) words.push(word);
  return words;
}

function splitWord(word: Row, first: number, rest: number): Row[] {
  const pieces: Row[] = [];
  let current: Row = [];
  let used = 0;
  let limit = Math.max(1, first);
  for (const { text, ...style } of word) {
    for (const char of text) {
      const size = Bun.stringWidth(char);
      if (used > 0 && used + size > limit) {
        pieces.push(current);
        current = [];
        used = 0;
        limit = Math.max(1, rest);
      }
      push(current, { text: char, ...style });
      used += size;
    }
  }
  if (current.length) pieces.push(current);
  return pieces;
}

function wrapRow(row: Row, firstWidth: number, restWidth = firstWidth, deferFirst = false): Row[] {
  const words = tokenize(row);
  if (!words.length) return [];
  const lines: Row[] = [];
  let current: Row = [];
  let used = 0;
  let limit = Math.max(1, firstWidth);
  const nextLimit = Math.max(1, restWidth);
  for (const word of words) {
    const size = span(word);
    const pad = current.length ? 1 : 0;
    if (used + pad + size <= limit) {
      if (pad) {
        const prev = current[current.length - 1];
        const link = prev.link === word[0].link ? prev.link : undefined;
        push(current, { text: " ", tone: prev.tone, bold: prev.bold, italic: prev.italic, link });
      }
      word.forEach((segment) => push(current, segment));
      used += pad + size;
      continue;
    }
    if (current.length || (!lines.length && deferFirst && size <= nextLimit)) {
      lines.push(current);
      current = [];
      limit = nextLimit;
    }
    const parts = size <= limit ? [word] : splitWord(word, limit, nextLimit);
    lines.push(...parts.slice(0, -1));
    current = parts[parts.length - 1].slice();
    used = span(current);
    limit = nextLimit;
  }
  lines.push(current);
  return lines;
}

function headline(text: string, style: Omit<Segment, "text">): Row {
  const lead = topic(text);
  const main = prose(lead, style);
  return lead === text ? main : [...main, ...prose(text.slice(lead.length))];
}

function opening({ lead, badge, title, right }: Omit<Section, "notes">, width: number): Row {
  const room = right.length ? width - gap - span(right) : width;
  const left = fit([...lead, ...(span(lead) + span(badge) <= room ? badge : []), ...title], room);
  if (!right.length) return left;
  return [...left, { text: " ".repeat(width - span(left) - span(right)), tone: "muted" }, ...right];
}

function undrawn(step: Step, { hidden, looped }: Graph, progress: Progress | undefined): Row[] {
  const missing = hidden.get(step.n);
  return [
    ...(missing ? [[{ text: `⇠ also waits on ${missing.join(", ")}`, tone: "muted" }] satisfies Row] : []),
    ...(looped ? [] : repairs(step, progress)),
  ];
}

function waits(step: Step, previous: Step | undefined): Row[] {
  const usual = previous ? step.after.length === 1 && step.after[0] === previous.n : !step.after.length;
  return usual ? [] : [[{ text: `⇠ waits on ${step.after.join(", ") || "nothing"}`, tone: "muted" }]];
}

function repairs({ n, repair }: Step, progress: Progress | undefined): Row[] {
  if (!repair) return [];
  const budget = progress ? `${progress.rounds[n] ?? 0}/${repair.max} rounds` : `max ${repair.max}`;
  return [
    [
      { text: "↺ ", tone: "orange" },
      { text: `repairs ${repair.to.join(", ")} · ${budget}`, tone: "muted" },
    ],
  ];
}

function ship({ kind, text }: Line, go: { spent: boolean } | "ask" | undefined): Row {
  const [, word, named] = /^(?:(go|ask) )?(.*)$/u.exec(text)!;
  const [, operation, repo] = [
    text,
    ...["operation", "repo"].map((key) => new RegExp(`"${key}":"([^"]+)"`).exec(text)?.[1]),
  ];
  const given = go === undefined ? word === "go" && kind !== "post" : go !== "ask";
  const state: Segment =
    typeof go === "object" && go.spent
      ? { text: " · Used", tone: "muted" }
      : given
        ? { text: " · Go", tone: "success" }
        : { text: " · Ask me", tone: "yellow" };
  return [
    { text: `⇡ ${kind} `, tone: "muted" },
    { text: kind === "post" && operation ? `${operation} ${repo ?? ""}`.trim() : named, tone: "text" },
    state,
  ];
}

function mark({ kind, text }: Exclude<Detail, Line>, bullet: Segment, tone: Segment["tone"] = "text"): Row {
  switch (kind) {
    case "item":
      return [bullet, ...prose(text, { tone })];
    case "done":
      return [{ text: "⚑ ", tone: "success" }, ...prose(text)];
    case "if":
      return [{ text: "⑂ only if ", tone: "muted" }, ...prose(text, { tone: "text", italic: true })];
  }
}

function center(graph: readonly Row[], width: number): Row[] {
  const pad: Row = [{ text: " ".repeat(Math.floor((width - Math.max(...graph.map(span))) / 2)), tone: "muted" }];
  return graph.map((row) => pad.concat(row));
}

function fit(row: Row, width: number): Row {
  if (span(row) <= width) return row;
  const kept: Row = [];
  let room = width;
  for (const [index, segment] of row.entries()) {
    const size = Bun.stringWidth(segment.text);
    if (size < room) {
      kept.push(segment);
      room -= size;
      continue;
    }
    const rest = row
      .slice(index)
      .map(({ text }) => text)
      .join("");
    kept.push({ ...segment, text: clip(rest, room) });
    break;
  }
  return kept;
}

function span(row: Row) {
  return row.reduce((sum, { text }) => sum + Bun.stringWidth(text), 0);
}
