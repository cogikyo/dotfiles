import type { Plugin } from "@opencode/plugin/tui";
import type { Renderable } from "@opentui/core";
import { Schema } from "effect";
import { watch, type FSWatcher } from "node:fs";
import { onCleanup, untrack } from "solid-js";
import { hiddenRoot } from "../sessions/choices.ts";
import { located } from "../sessions/path.ts";
import { tag } from "../sessions/tags.ts";
import { Read } from "./rpc.ts";
import { library, offers } from "./kept.ts";

type Context = Plugin.Context;
type Message = NonNullable<ReturnType<Context["data"]["session"]["message"]["get"]>>;
type Assistant = Extract<Message, { type: "assistant" }>;
type Tool = Extract<Assistant["content"][number], { type: "tool" }>;
type Activity = { id: string } | { after: string };
type Anchor = { message: string; call: string; first: boolean; group: Activity; link: string };
export type Page = { title: string; link: string };
const offered = Schema.is(Read);

export function offer(part: Tool) {
  if (part.name !== "questions" || part.state.status === "streaming") return;
  const keep: unknown = part.state.input.keep;
  return offered(keep) ? keep.link : undefined;
}

function separate(message: Message) {
  if (message.type === "idle") return !!message.error;
  if (message.type === "compaction") return message.status !== "running";
  if (message.type !== "synthetic") return true;
  const instruction = message.metadata?.instruction;
  if (
    instruction &&
    typeof instruction === "object" &&
    !Array.isArray(instruction) &&
    Array.isArray(instruction.paths) &&
    instruction.paths.some((file) => typeof file === "string")
  )
    return false;
  return !!message.description?.trim();
}

function endsGroup(message: Assistant) {
  return message.error || message.retry || (message.finish && !["tool-calls", "unknown"].includes(message.finish));
}

const partID = (message: string, part: string) => `session-part:${message}:${part}`;

function anchors(messages: readonly Message[], pending: ReadonlySet<string>, boundary?: string) {
  const all: Anchor[] = [];
  let group: Activity | undefined;
  const loaded = boundary && messages.some((message) => message.id === boundary);
  for (const message of messages) {
    if (message.id === boundary) break;
    if (pending.has(message.id) || (boundary && !loaded && message.id >= boundary)) continue;
    if (message.type !== "assistant") {
      if (separate(message)) group = undefined;
      continue;
    }
    group = project(message, group, all);
    if (endsGroup(message)) group = undefined;
  }
  return all;
}

function project({ id, content }: Assistant, group: Activity | undefined, all: Anchor[]) {
  let previous: string | undefined;
  let ordinal = 0;
  let first = true;
  for (const part of content) {
    const text = part.type === "text" ? `text:${ordinal++}` : undefined;
    if (part.type !== "tool" && !untrack(() => part.text.trim())) continue;
    const single = part.type === "tool" && part.name.toLowerCase() === "question" ? part.id : text;
    if (single) {
      previous = previous ? partID(id, single) : id;
      group = undefined;
      continue;
    }
    if (!group) {
      group = previous ? { after: previous } : { id };
      previous = id;
    }
    if (part.type !== "tool" || part.name !== "questions") continue;
    const link = offer(part);
    if (link) all.push({ message: id, call: part.id, first, group, link });
    first = false;
  }
  return group;
}

function plain(node?: Renderable) {
  return node && "plainText" in node && typeof node.plainText === "string" ? node.plainText : undefined;
}

function standalone(row: Renderable) {
  const line = row.getChildren()[0]?.getChildren()[0];
  const [icon, label] = line?.getChildren() ?? [];
  const mark = plain(icon);
  return (
    plain(line) === "⋯ questions" ||
    (plain(label) === "questions" &&
      (mark === "✓" || mark === "✗" || icon?.getChildren()[0]?.id?.startsWith("spinner-")))
  );
}

function activity(row: Renderable) {
  const header = row.getChildren()[0]?.getChildren()[0]?.getChildren()[0];
  const [icon, label] = header?.getChildren() ?? [];
  const mark = plain(icon);
  return (
    mark === "+" || mark === "−" || /(?:\b\d+ tools?\b|Running questions…)/u.test(plain(label) ?? plain(header) ?? "")
  );
}

function target(
  rows: readonly Renderable[],
  byID: ReadonlyMap<string, number>,
  { message, call, first, group }: Anchor,
) {
  const direct = byID.get(partID(message, call));
  if (direct !== undefined) return rows[direct];
  const start = byID.get(message);
  if (first && start !== undefined && standalone(rows[start])) return rows[start];
  const at = byID.get("after" in group ? group.after : group.id);
  if (at === undefined) return;
  const row = rows["after" in group ? at + 1 : at];
  if (!row || ("after" in group && row.id)) return;
  if (activity(row)) return row;
}

function observe(context: Context, sessionID: string) {
  let current: Awaited<ReturnType<typeof offers>> | undefined;
  let revision = 0;
  const load = async () => {
    const version = ++revision;
    const saved = await offers(sessionID).catch((error: unknown) => {
      if (version === revision) console.error("read plan pages", error);
    });
    if (version !== revision) return;
    current = saved || undefined;
    context.renderer.requestRender();
  };
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function retry(error: unknown) {
    if (closed) return;
    watcher?.close();
    watcher = undefined;
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    if (!missing) console.error("watch plan pages", error);
    timer = setTimeout(start, missing ? 1000 : 5000);
  }
  function start() {
    try {
      watcher = watch(library, { recursive: true }, (event) => {
        if (event === "rename") void load();
      });
      watcher.once("error", retry);
      void load();
    } catch (error) {
      retry(error);
    }
  }
  start();
  return {
    users: 0,
    get: (key: string) => current?.get(key),
    close() {
      revision++;
      closed = true;
      clearTimeout(timer);
      watcher?.close();
    },
  };
}

const readers = new Map<string, ReturnType<typeof observe>>();

export function plans(context: Context, sessionID: string, messages: readonly Message[]) {
  const session = context.data.session.get(sessionID);
  if (!session || tag(session.title)?.flags.includes("refusals")) return;
  const pending = new Set(context.data.session.pending.list(sessionID).map((item) => item.id));
  const calls = anchors(messages, pending, session.revert?.messageID);
  if (!calls.length) return;
  let reader;
  try {
    if (session.fork && hiddenRoot(located(context.app.channel), sessionID)) return;
    reader = readers.get(sessionID) ?? observe(context, sessionID);
  } catch (error) {
    console.error("read plan pages", error);
    return;
  }
  readers.set(sessionID, reader);
  reader.users++;
  onCleanup(() => {
    reader.users--;
    queueMicrotask(() => {
      if (reader.users) return;
      readers.delete(sessionID);
      reader.close();
    });
  });
  return (rows: readonly Renderable[]) => {
    const byID = new Map(rows.map((row, index) => [row.id, index]));
    const found = new Map<Renderable, Page[]>();
    for (const anchor of calls) {
      const { message, call, link } = anchor;
      const saved = reader.get(link.slice(-64));
      if (!saved || saved.message !== message || saved.call !== call) continue;
      const row = target(rows, byID, anchor);
      if (!row) continue;
      const pages = found.get(row) ?? [];
      pages.push({ title: saved.title, link });
      found.set(row, pages);
    }
    return found;
  };
}
