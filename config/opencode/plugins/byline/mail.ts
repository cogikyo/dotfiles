import {
  isTextNodeRenderable,
  MouseButton,
  TextAttributes,
  TextRenderable,
  Yoga,
  type CliRenderer,
  type MouseEvent,
  type Renderable,
} from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";
import { LayoutSlotRenderable } from "@opentui/solid";
import { glyphs, type Mail, read, sent, source } from "../mail/mail.ts";
import { looks } from "../mail/tone.ts";
import { padding, type Item, type Letter } from "./lane.ts";
import { native, owned, textual, type Ledger } from "./ledger.ts";
import { clip, flatten, locate, put, whole } from "./notice.ts";

type Context = Plugin.Context;
type Data = Context["data"]["session"];
type Kind = "mail" | "sent";
type Found = Extract<Item, { kind: Kind }>;
type Scan = { context: Context; ledger: Ledger };
type Extra = { parent: Renderable; key: string; style: Record<string, unknown>; content: string; visible?: boolean };

const tone = looks.standard.tone;
const gutter = 2;
const legible = 32;
const marks = new Set<string>([...Object.values(glyphs), ...Object.values(looks).map((look) => look.glyph)]);
const letters = new WeakMap<Renderable, Letter>();
const extras = new WeakMap<Renderable, Map<string, TextRenderable>>();
const folds = new WeakMap<Renderable, string | undefined>();
const opened = new Set<string>();
const primary: number = MouseButton.LEFT;
let armed: string | undefined;
const disarm = () => {
  armed = undefined;
};

function inline(row: Renderable) {
  const [box, ...more] = shown(row);
  const [line, ...extra] = box ? shown(box) : [];
  const [icon, text, ...rest] = line ? shown(line) : [];
  if (more.length > 0 || extra.length > 0 || rest.length > 0 || !textual(icon) || !textual(text)) return;
  return { icon, text };
}

export const candidate = (item: Item): item is Found => item.kind === "mail" || item.kind === "sent";

export function letter(row: Renderable): Found | undefined {
  const { icon, text } = inline(row) ?? {};
  if (!icon || !text) return;
  const [node, ...tail] = text.textNode.children;
  if (tail.length > 0 || !isTextNodeRenderable(node)) return;
  const full = whole(node);
  const mark = flatten(icon.textNode);
  const call = full.startsWith(`${source} [`);
  if (!marks.has(mark) && mark !== (call ? "✓" : "◈")) return;
  const fields = { tone, icon, text, full };
  const lane = Object.assign(letters.get(row) ?? fields, fields);
  letters.set(row, lane);
  return { kind: call ? "sent" : "mail", row, lane };
}

export function nested(row: Renderable): Found[] {
  const [anchor] = shown(row);
  const [group, list] = anchor ? shown(anchor) : [];
  const [line] = group ? shown(group) : [];
  const [icon] = line ? shown(line) : [];
  if (!list || !textual(icon) || flatten(icon.textNode) !== "−") return [];
  return shown(list).flatMap((entry) => {
    const found = letter(entry);
    return found?.kind === "sent" ? [found] : [];
  });
}

export function resolve(items: readonly Item[], session: Data, sessionID?: string) {
  const found = new Map<Letter, Mail>();
  if (sessionID === undefined || !items.some(candidate)) return found;
  const messages = session.message.list(sessionID);
  const parked = new Set(session.pending.list(sessionID).map((item) => item.id));
  const order = locate(items, messages);
  let end = messages.length;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (item.kind !== "mail") continue;
    const low = order.findLast((value, index) => index < at && value !== undefined) ?? -1;
    const high = order.find((value, index) => index > at && value !== undefined) ?? messages.length;
    for (let index = Math.min(end, high) - 1; index > low; index--) {
      const message = messages[index];
      if (message.type !== "synthetic" || message.description !== item.lane.full) continue;
      end = index;
      const mail = parked.has(message.id) ? undefined : read(message.metadata);
      if (mail) found.set(item.lane, mail);
      break;
    }
  }
  pair(items, messages, order, found);
  return found;
}

function pair(
  items: readonly Item[],
  messages: Parameters<typeof sent>[0],
  order: readonly (number | undefined)[],
  found: Map<Letter, Mail>,
) {
  const index = new Map(messages.map((message, at) => [message, at]));
  const outbox = sent(messages).map(({ message, part, state, mail }) => ({
    message,
    part,
    mail,
    at: index.get(message) ?? -1,
    full: summary(part.name, state.input),
  }));
  type Entry = (typeof outbox)[number];
  const used = new Set<Entry>();
  const bind = (item: Found, entry: Entry) => {
    found.set(item.lane, entry.mail);
    used.add(entry);
  };
  const settle = (run: readonly Found[], first: number) => {
    const end = first + run.length;
    const low = order.findLast((value, at) => at < first && value !== undefined) ?? 0;
    const next = order.findIndex((value, at) => at >= end && value !== undefined);
    const bound = order[next];
    const high = bound === undefined ? messages.length : messages[bound].id === items[next].row.id ? bound : bound + 1;
    const pool = outbox.filter((entry) => !used.has(entry) && entry.at >= low && entry.at < high);
    const fits = pool.flatMap((_, at) => (run.every((item, j) => pool[at + j]?.full === item.lane.full) ? [at] : []));
    if (fits.length === 1) run.forEach((item, j) => bind(item, pool[fits[0] + j]));
  };
  let run: Found[] = [];
  for (const [at, item] of items.entries()) {
    if (item.kind === "sent" && order[at] === undefined) {
      run.push(item);
      continue;
    }
    if (run.length > 0) settle(run, at - run.length);
    run = [];
    if (item.kind !== "sent") continue;
    const [, messageID = item.row.id, partID] = /^session-part:([^:]+):(.+)$/.exec(item.row.id) ?? [];
    const entry = outbox.find(
      (call) =>
        !used.has(call) &&
        call.full === item.lane.full &&
        call.message.id === messageID &&
        (partID === undefined || call.part.id === partID),
    );
    if (entry) bind(item, entry);
  }
  if (run.length > 0) settle(run, items.length - run.length);
}

export function compose(item: Found, mail: Mail, scan: Scan) {
  const { context, ledger } = scan;
  const { row, kind, lane } = item;
  const { icon, text, full } = lane;
  const line = text.parent;
  const box = line?.parent;
  const [mark] = icon.textNode.children;
  const [node] = text.textNode.children;
  if (!line || !box || !(text instanceof TextRenderable) || !isTextNodeRenderable(mark) || !isTextNodeRenderable(node))
    return;
  const theme = context.theme.text;
  const key = `${kind}:${mail.id}`;
  const open = opened.has(key);
  const indent = padding(box, Yoga.Edge.Left);
  const room = Math.trunc(box.width) - indent - gutter;
  const { postmark, subject } = header(kind, mail, room, open);
  const look = looks[mail.level];
  lane.tone = look.tone;
  lane.fill = look.fill;
  const edits = [
    ledger.write(row, mark, 0, look.glyph),
    ledger.paint(row, icon, look.tone),
    put(row, node, { key: "mail", full, value: subject, label: subject }, ledger),
    ledger.paint(row, node, look.tone),
    ledger.adjust(row, "weight", look.bold ? TextAttributes.BOLD : TextAttributes.NONE, {
      get: () => node.attributes,
      set: (value) => (node.attributes = value),
    }),
    ledger.adjust(row, "wrap", open ? "word" : "none", {
      get: () => text.wrapMode,
      set: (value) => (text.wrapMode = value),
    }),
    attach(
      row,
      {
        parent: box,
        key: "edge",
        style: { position: "absolute", top: 0, bottom: 0, left: 0, width: indent, selectable: false },
        content: "",
      },
      scan,
    ),
    ledger.adjust<string | undefined>(row, "fold", key, fold(line, box, context.renderer)),
    attach(
      row,
      {
        parent: line,
        key: "detail",
        style: { fg: theme.muted, flexShrink: 0 },
        content: postmark,
        visible: postmark !== "",
      },
      scan,
    ),
    attach(
      row,
      {
        parent: row,
        key: "body",
        style: { wrapMode: "word", marginLeft: indent + gutter, fg: theme.base },
        content: mail.body,
        visible: open,
      },
      scan,
    ),
  ];
  const detail = extras.get(line)?.get("detail");
  const body = extras.get(row)?.get("body");
  if (edits.includes(true)) text.onLifecyclePass?.();
  if (!detail || !body) return;
  return { mark: { node: icon, x: 0, glyph: look.glyph }, text, detail, body };
}

function fold(line: Renderable, box: Renderable, renderer: CliRenderer) {
  return {
    get: () => folds.get(line),
    set: (key: string | undefined) => {
      folds.set(line, key);
      const down = (event: MouseEvent) => {
        armed = event.button === primary ? key : undefined;
      };
      const up = (event: MouseEvent) => {
        const click = key !== undefined && armed === key;
        armed = undefined;
        if (renderer.getSelection()?.getSelectedText()) return;
        event.stopPropagation();
        if (!click) return;
        if (!opened.delete(key)) opened.add(key);
        line.requestRender();
      };
      for (const target of [line, extras.get(box)?.get("edge")]) {
        if (!target) continue;
        target.onMouseDown = key === undefined ? undefined : down;
        target.onMouseDrag = key === undefined ? undefined : disarm;
        target.onMouseDrop = key === undefined ? undefined : disarm;
        target.onMouseUp = key === undefined ? undefined : up;
      }
    },
  };
}

function attach(row: Renderable, { parent, key, style, content, visible = true }: Extra, { context, ledger }: Scan) {
  const slots = extras.get(parent) ?? new Map<string, TextRenderable>();
  extras.set(parent, slots);
  const known = slots.get(key);
  const text = known && !known.isDestroyed ? known : new TextRenderable(context.renderer, style);
  owned.add(text);
  slots.set(key, text);
  if (text.plainText !== content) text.content = content;
  const toggled = text.visible !== visible;
  text.visible = visible;
  if (text.parent === parent) return toggled;
  parent.add(text);
  ledger.record(row, text, () => text.destroy());
  return true;
}

function header(kind: Kind, mail: Mail, room: number, open: boolean) {
  const peer = kind === "sent" ? `→ ${mail.recipient}` : mail.sender;
  const want = Math.min(Bun.stringWidth(mail.subject), legible);
  const tiers = [` ${peer} · ${when(mail.sent)}`, ` ${peer}`, ""];
  const postmark = tiers.find((value) => room - Bun.stringWidth(value) >= want) ?? "";
  const subject = open ? mail.subject : clip(mail.subject, room - Bun.stringWidth(postmark));
  return { postmark, subject };
}

function when(time: number) {
  const date = new Date(time);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return clock;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
}

function shown(node: Renderable) {
  // Hidden slot placeholders are not extra content in the host row's shape.
  return native(node).filter((child) => !(child instanceof LayoutSlotRenderable));
}

function summary(tool: string, input: Record<string, unknown>) {
  const entries = Object.entries(input).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value));
  if (entries.length === 0) return tool;
  return `${tool} ${`[${entries.map(([key, value]) => `${key}=${String(value)}`).join(", ")}]`.replace(/\s+/g, " ")}`;
}
