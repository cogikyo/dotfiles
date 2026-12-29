import {
  BoxRenderable,
  StyledText,
  TextAttributes,
  TextRenderable,
  Yoga,
  fg,
  type CliRenderer,
  type RGBA,
  type Renderable,
  type TextChunk,
} from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";
import { Schema } from "effect";
import { open, tint } from "../artifact/link.ts";
import { chunk, inline, type Span } from "../question/inline.ts";
import { offer, plans, type Page } from "../question/plans.ts";
import { Ask as Current, caps, id as questionID } from "../question/rpc.ts";
import { parchment, scroll } from "../question/sidebar.tsx";
import { native, owned, type Ledger } from "./ledger.ts";
import { padding } from "./lane.ts";
import { clip } from "./notice.ts";

type Context = Plugin.Context;
type Message = NonNullable<ReturnType<Context["data"]["session"]["message"]["get"]>>;
type Notice = Extract<Message, { type: "synthetic" }>;
type Tool = Extract<Extract<Message, { type: "assistant" }>["content"][number], { type: "tool" }>;
type Option = { label: string; name: string; star: boolean; description: string };
type Ask = { header: string; question: string; options: readonly Option[]; link?: string };
type Answer = { choices: readonly string[]; typed: readonly string[]; images?: string };
type Form = { asks: readonly Ask[]; answers?: readonly Answer[]; note?: string };
export type History = { entries: ReadonlyMap<string, readonly (Form | undefined)[]>; pages?: ReturnType<typeof plans> };
type Tones = { accent: RGBA; text: RGBA; muted: RGBA; rule: RGBA; agreed: RGBA; star: RGBA; web: RGBA };
type Paint = { renderer: CliRenderer; tones: Tones; column: number; room: number; visit: (link: string) => void };
type Scan = { context: Context; sessionID: string; ledger: Ledger; receipts: ReturnType<typeof receipts> };

const recommended = /\s*\(recommended\)\s*$/i;
const outcomes = /^(?:(Answered|Dismissed|Withdrew|Dropped) \d+ questions?$|Answered by )/;
const headings = /^(# Questions|Asked \d+ questions?|(⋯ )?Asking questions…)$/;
const notes = new Map([
  ["dismissed", "Dismissed"],
  ["withdrawn", "Withdrawn for waiting mail"],
  ["failed", "Not answered"],
]);
const shown = new WeakMap<Renderable, { key: string; node: Renderable }>();

export function question(row: Renderable, blocks: readonly Renderable[], scan: Scan) {
  const { context, ledger } = scan;
  titles(row, scan.receipts.pages?.get(row), scan);
  const [block, ...extra] = blocks;
  const form = lookup(row, block, scan);
  if (form === undefined && !shown.has(row)) return false;
  if (!form || !block || extra.length > 0 || !hosts(block)) {
    revert(row, blocks, ledger);
    return true;
  }
  const tones = palette(context);
  if (form.asks[0].link) tones.accent = parchment;
  const column = Math.max(1, inset(block));
  const room = Math.max(0, Math.trunc(row.width) - column - 2);
  const key = JSON.stringify([form, Object.values(tones).map((tone) => tone.toInts()), column, room]);
  const known = shown.get(row);
  const fresh = known?.key === key && !known.node.isDestroyed;
  const node = fresh
    ? known.node
    : build(form, { renderer: context.renderer, tones, column, room, visit: (link) => open(context, link) });
  if (known && known.node !== node) unmount(known.node, ledger);
  shown.set(row, { key, node });
  ledger.hide(block);
  if (node.parent !== row) {
    row.add(node);
    ledger.record(node, node, () => node.destroyRecursively());
  }
  return true;
}

function lookup(row: Renderable, block: Renderable | undefined, { context, sessionID, receipts: { forms } }: Scan) {
  const part = find(row, block, context, sessionID);
  return part?.name === "question" ? (parse(part.state) ?? false) : forms.get(row);
}

export function history(context: Context, sessionID?: string): History {
  const entries = new Map<string, (Form | undefined)[]>();
  if (!sessionID) return { entries };
  const cards = new Map<string, Card>();
  const messages = context.data.session.message.list(sessionID);
  let standalone = false;
  for (const message of messages) {
    if (message.type === "assistant") {
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== "questions") continue;
        if (offer(part)) standalone = true;
        else collect(part, cards);
      }
      continue;
    }
    if (message.type !== "synthetic" && message.type !== "system") continue;
    const caption = message.description;
    if (!caption || !outcomes.test(caption)) continue;
    const forms = entries.get(caption) ?? [];
    forms.push(
      message.type === "synthetic" && message.metadata?.source === "question"
        ? outcome(message, cards, context, sessionID)
        : undefined,
    );
    entries.set(caption, forms);
  }
  return { entries, pages: standalone ? plans(context, sessionID, messages) : undefined };
}

export function receipts(rows: readonly Renderable[], { entries, pages }: History) {
  return { forms: match(rows, entries), pages: pages?.(rows) };
}

function match(rows: readonly Renderable[], entries: History["entries"]) {
  const found = new Map<Renderable, Form>();
  if (!entries.size) return found;
  const matches = new Map<string, Renderable[]>();
  for (const row of rows) {
    if (row.id?.startsWith("session-part:")) continue;
    const [block] = native(row);
    const [icon, label] = block?.getChildren()[0]?.getChildren() ?? [];
    if (plain(icon) !== "◈") continue;
    const caption = plain(label);
    if (!caption || !entries.has(caption)) continue;
    const group = matches.get(caption) ?? [];
    group.push(row);
    matches.set(caption, group);
  }
  for (const [caption, group] of matches) {
    const forms = entries.get(caption);
    if (forms?.length !== group.length) continue;
    forms.forEach((form, at) => {
      if (form) found.set(group[at], form);
    });
  }
  return found;
}

const Card = Schema.Union([
  Current,
  Schema.Struct({ ...Current.fields, read: Current.fields.read.schema.fields.link }),
]);
type Card = typeof Card.Type;
const card = Schema.is(Card);

function collect({ state }: Tool, cards: Map<string, Card>) {
  if (state.status !== "completed" || state.content[0].type !== "text") return;
  const asks = state.input.ask;
  if (!Array.isArray(asks) || asks.length > caps.asks || !asks.every(card)) return;
  let rest = state.content[0].text;
  for (const [at, item] of asks.entries()) {
    const id = rest.split(" ", 2)[1];
    const prefix = `${at ? ", " : "Asked "}${id} ("${item.header}")`;
    if (!questionID.test(id) || !rest.startsWith(prefix)) return;
    cards.set(id, item);
    rest = rest.slice(prefix.length);
  }
}

function outcome(message: Notice, cards: ReadonlyMap<string, Card>, context: Context, sessionID: string) {
  const { id, messageID, callID, state, answers } = message.metadata ?? {};
  if (typeof messageID !== "string") {
    if (typeof id !== "string" || state !== "answered") return;
    const item = cards.get(id);
    return item && reply(message, id, item);
  }
  const call = context.data.session.message.get(sessionID, messageID);
  const asked =
    call?.type === "assistant"
      ? call.content.find((item): item is Tool => item.type === "tool" && item.id === callID)
      : undefined;
  const asks = asked && questions(asked.state);
  if (!asks) return;
  if (state === "answered") return answered(asks, answers);
  const note = typeof state === "string" ? notes.get(state) : undefined;
  return note ? { asks, note } : undefined;
}

function speaker(message: Notice, header: string) {
  const { by, via } = message.metadata ?? {};
  const suffix = `: ${header}`;
  if (!message.description?.endsWith(suffix) || typeof by !== "string") return;
  const who = message.description.slice("Answered by ".length, -suffix.length);
  if (by === "user") return who === `Cullyn (${via === "phone" ? "phone" : "desk"})` ? who : undefined;
  return who.startsWith("session ") && who.endsWith(`(${by})`) ? who : undefined;
}

function picks(selected: string | undefined, { options = [], multiple, read }: Card) {
  if (!selected) return [];
  const labels = options.map(({ label }) => label);
  if (multiple && selected.includes("; ") && labels.some((label) => label.includes("; "))) return;
  const choices = multiple ? selected.split("; ") : [selected];
  return typeof read === "string" || choices.every((value) => labels.includes(value)) ? choices : undefined;
}

const readingNote =
  /\n(?:Act on his reply\. Send another page only if he says he's still lost\. His words alone approve nothing|(?:He has read the page\. Go on |(?:If he's|He's) [^,\n]+, (?:so )?rewrite the part )[^\n]+(?:this approves nothing new|ask again before anything else))\.$/;

function readAnswer(body: string, id: string, item: Card): Answer | undefined {
  if (item.read) body = body.replace(readingNote, "");
  const images = /(?:^|\n)(\d+ images?) came with it; read with `questions \{read: "(qst_\w+)"\}`\.$/.exec(body);
  const attached = images?.[2] === id ? images : undefined;
  const data = attached ? body.slice(0, attached.index) : body;
  const fields = /^(?:Choice: ([^\n]+)(?:\n|$))?(?:Answer: (.+))?$/s.exec(data);
  if (!fields) return;
  const [, selected, text] = fields;
  if (!selected && !text && !attached) return;
  const choices = picks(selected, item);
  if (!choices) return;
  return { choices, typed: text ? [text] : [], images: attached?.[1] };
}

function reply(message: Notice, id: string, item: Card): Form | undefined {
  const who = speaker(message, item.header);
  if (!who) return;
  const caveat = message.metadata?.by === "user" ? "" : "These are not Cullyn's words, and they approve nothing.\n";
  const prefix = `Question ${id} ("${item.header}") was answered by ${who}.\n${caveat}`;
  if (!message.text.startsWith(prefix)) return;
  const body = message.text.slice(prefix.length);
  const given = readAnswer(item.unpark ? body.replace(/^Unpark: [^\n]+\n/, "") : body, id, item);
  if (!given) return;
  const options = (item.options ?? []).map(({ label, description, recommended: star }) => ({
    label,
    name: label,
    description: description ?? "",
    star: !!star,
  }));
  for (const label of given.choices) {
    if (!options.some(({ label: existing }) => existing === label))
      options.push({ label, name: label, description: "", star: false });
  }
  const link = typeof item.read === "string" ? item.read : item.read?.link;
  return {
    asks: [{ header: `${item.header} · Answered by ${who}`, question: item.text, options, link }],
    answers: [given],
  };
}

function find(row: Renderable, block: Renderable | undefined, { data }: Context, sessionID: string) {
  const [, messageID, partID] = /^session-part:([^:]+):(.+)$/.exec(row.id) ?? [];
  const message = data.session.message.get(sessionID, messageID ?? row.id);
  if (message?.type !== "assistant" || (partID === undefined && !heading(block))) return;
  return message.content.find(
    (part): part is Tool =>
      part.type === "tool" && (partID === undefined ? part.name === "question" : part.id === partID),
  );
}

function heading(block: Renderable | undefined, pattern = headings) {
  const [first] = block?.getChildren() ?? [];
  const row = plain(first) === undefined ? (first?.getChildren() ?? []) : [];
  return [first, ...row].map(plain).find((text) => text !== undefined && pattern.test(text));
}

function parse(state: unknown): Form | undefined {
  const asks = questions(state);
  if (!asks || !record(state)) return;
  if (state.status === "error") return dismissed(state.error) ? { asks, note: "Dismissed" } : undefined;
  if (state.status !== "completed" || !record(state.metadata)) return;
  return answered(asks, state.metadata.answers);
}

function questions(state: unknown) {
  if (!record(state) || !record(state.input) || !Array.isArray(state.input.questions)) return;
  const asks = state.input.questions.map(ask);
  return asks.length > 0 && asks.every((item): item is Ask => item !== undefined) ? asks : undefined;
}

function answered(asks: readonly Ask[], answers: unknown): Form | undefined {
  if (!Array.isArray(answers) || answers.length !== asks.length || !answers.every(strings)) return;
  const replies = answers.map((values, index) => {
    const given = values.filter((value) => value.trim());
    const labels = new Set(asks[index].options.map(({ label }) => label));
    return {
      choices: given.filter((value) => labels.has(value)),
      typed: given.filter((value) => !labels.has(value)).map((value) => value.trimEnd()),
    };
  });
  return { asks, answers: replies };
}

function ask(value: unknown): Ask | undefined {
  if (!record(value) || typeof value.question !== "string" || typeof value.header !== "string") return;
  if (!Array.isArray(value.options)) return;
  const options = value.options.map(option);
  if (!options.every((item) => item !== undefined)) return;
  return { header: value.header, question: value.question, options };
}

function option(value: unknown): Option | undefined {
  if (!record(value) || typeof value.label !== "string") return;
  const description = typeof value.description === "string" ? value.description : "";
  return {
    label: value.label,
    name: value.label.replace(recommended, ""),
    star: recommended.test(value.label),
    description,
  };
}

function dismissed(error: unknown) {
  return record(error) && typeof error.message === "string" && error.message.includes("user dismissed");
}

function hosts(block: Renderable) {
  const title = heading(block);
  if (title === "# Questions") return "border" in block && block.border !== false;
  return /^Asked \d+ questions?$/.test(title ?? "") || heading(block, outcomes) !== undefined;
}

function inset(block: Renderable) {
  const border =
    "border" in block && (block.border === true || (Array.isArray(block.border) && block.border.includes("left")));
  return (border ? 1 : 0) + padding(block, Yoga.Edge.Left);
}

function palette(context: Context): Tones {
  const theme = context.theme;
  // The theme types only accent, interactive, and neutral hues; read `purple` by name when it exists, as accent did on 2.3.2.
  const hues: Partial<Record<string, typeof theme.hue.accent>> = theme.hue;
  return {
    accent: (hues.purple ?? theme.hue.accent)[context.themeMode === "light" ? 300 : 200],
    text: theme.text.base,
    muted: theme.text.muted,
    rule: theme.border.base,
    agreed: theme.text.feedback.success.base,
    star: theme.text.action.primary.selected,
    web: tint(context, false),
  };
}

function build({ asks, answers, note }: Form, paint: Paint) {
  const { renderer, tones } = paint;
  const root = new BoxRenderable(renderer, {
    border: true,
    borderStyle: "rounded",
    borderColor: answers ? tones.accent : tones.muted,
    titleColor: answers ? tones.accent : tones.muted,
    title: asks[0].link ? ` ${scroll} ` : ` ${asks.length} ${asks.length === 1 ? "question" : "questions"} `,
    paddingLeft: paint.column - 1,
    paddingRight: 1,
    flexShrink: 0,
  });
  for (const [index, item] of asks.entries()) {
    if (index > 0) root.add(new BoxRenderable(renderer, { border: ["top"], borderColor: tones.rule, flexShrink: 0 }));
    for (const node of section(item, answers?.[index], paint)) root.add(node);
  }
  if (note) root.add(new TextRenderable(renderer, { content: note, fg: tones.muted, marginTop: 1 }));
  owned.add(root);
  return root;
}

function clickable(renderer: CliRenderer, header: string, visit: () => void) {
  const title = line(renderer, header, parchment);
  title.alignSelf = "flex-start";
  title.selectable = false;
  title.attributes = TextAttributes.UNDERLINE;
  title.onMouseUp = (event) => {
    if (event.button !== 0 || event.isDragging || renderer.getSelection()?.getSelectedText()) return;
    event.stopPropagation();
    visit();
  };
  return title;
}

const links = new WeakMap<Renderable, { key: string; node: Renderable }>();

function titles(row: Renderable, pages: Page[] | undefined, { context, ledger }: Scan) {
  const known = links.get(row);
  if (!pages && !known) return;
  const key = JSON.stringify(pages);
  if (known && known.key === key && !known.node.isDestroyed) return;
  if (known) unmount(known.node, ledger);
  links.delete(row);
  if (!pages) return;
  const node = new BoxRenderable(context.renderer, { paddingLeft: 3, marginTop: 1, flexShrink: 0 });
  for (const { title, link } of pages)
    node.add(clickable(context.renderer, `${scroll} ${title}`, () => open(context, link)));
  owned.add(node);
  links.set(row, { key, node });
  row.add(node);
  ledger.record(node, node, () => node.destroyRecursively());
}

function section({ header, question: text, options, link }: Ask, answer: Answer | undefined, paint: Paint) {
  const { renderer, tones } = paint;
  const nodes: Renderable[] = [];
  if (header.trim()) {
    nodes.push(
      link
        ? clickable(renderer, header.trim(), () => paint.visit(link))
        : line(renderer, words(header.trim(), tones.muted, tones.web), tones.muted),
    );
  }
  nodes.push(new TextRenderable(renderer, { content: words(text, tones.accent, tones.web, true) }));
  const choices = options.map((item) => {
    const name = inline(item.name, "literal");
    const size = Bun.stringWidth(name.map((span) => span.text).join("")) + (item.star ? 2 : 0);
    return { ...item, name, size };
  });
  const width = Math.max(...choices.map(({ size }) => size));
  for (const item of choices) nodes.push(choice(item, answer?.choices.includes(item.label) ?? false, width, paint));
  for (const value of answer?.typed ?? []) nodes.push(typed(value, paint));
  if (answer?.images) nodes.push(line(renderer, `    ${answer.images}`, tones.muted));
  else if (answer && !answer.choices.length && !answer.typed.length)
    nodes.push(line(renderer, "  No answer", tones.muted));
  return nodes;
}

type Choice = Omit<Option, "name"> & { name: Span[]; size: number };

function choice(item: Choice, picked: boolean, width: number, { renderer, tones, room }: Paint) {
  const agreed = picked && item.star;
  const color = agreed ? tones.agreed : picked ? tones.text : tones.muted;
  const prefix = fg(agreed ? tones.agreed : tones.accent)(picked ? "  ✓ " : "    ");
  const chunks = item.name.map((span) => chunk(span, color, tones.web));
  if (item.star) chunks.push(fg(agreed ? tones.agreed : tones.star)(" ★"));
  const gap = " ".repeat(width - item.size + 2);
  const left = room - 4 - width - 2;
  const description = inline(item.description);
  const rich = [...item.name, ...description].some(({ link, bold, italic }) => link || bold || italic);
  if (rich && item.description)
    chunks.push(
      fg(tones.muted)(left > 1 ? gap : "  "),
      ...description.map((span) => chunk(span, tones.muted, tones.web)),
    );
  else if (item.description && left > 1)
    chunks.push(fg(tones.muted)(gap + clip(item.description.replace(/\s+/g, " ").trim(), left)));
  return indented(renderer, prefix, new StyledText(chunks), picked || rich);
}

function typed(value: string, { renderer, tones }: Paint) {
  return indented(renderer, fg(tones.accent)("  ✎ "), words(value, tones.text, tones.web), true);
}

function indented(renderer: CliRenderer, prefix: TextChunk, content: StyledText, wrap: boolean) {
  const box = new BoxRenderable(renderer, { flexDirection: "row", flexShrink: 0 });
  box.add(new TextRenderable(renderer, { content: new StyledText([prefix]), flexShrink: 0 }));
  box.add(new TextRenderable(renderer, { content, flexGrow: 1, flexShrink: 1, wrapMode: wrap ? "word" : "none" }));
  return box;
}

function words(value: string, color: RGBA, web: RGBA, bold = false) {
  const spans = inline(value);
  const strong = bold && !spans.some((span) => span.bold);
  return new StyledText(spans.map((span) => chunk({ bold: strong, ...span }, color, web)));
}

function line(renderer: CliRenderer, content: string | StyledText, color: RGBA) {
  return new TextRenderable(renderer, { content, fg: color, flexShrink: 0 });
}

function revert(row: Renderable, blocks: readonly Renderable[], ledger: Ledger) {
  const known = shown.get(row);
  if (!known) return;
  shown.delete(row);
  unmount(known.node, ledger);
  for (const block of blocks) ledger.restore(block);
}

function unmount(node: Renderable, ledger: Ledger) {
  ledger.restore(node);
  if (!node.isDestroyed) node.destroyRecursively();
}

function plain(node: Renderable | undefined) {
  return node && "plainText" in node && typeof node.plainText === "string" ? node.plainText : undefined;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
