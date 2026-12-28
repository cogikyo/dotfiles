import type { LanguageModelV3Message, LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import type { Message } from "@opencode/plugin/message";
import { quoted } from "./prompt.ts";
import type { Block } from "./session.ts";

export type Meta = { session: string; owner: string; users: number; digest: string };

export type Returned = { id: string; name: string; output: LanguageModelV3ToolResultOutput };

export type Plan = {
  known?: { session: string; users: number };
  system: string;
  results: Returned[];
  next: Block[];
  full: Block[];
  meta: (session: string) => Meta | undefined;
};

export const budget = 180_000; // agy truncates at 192,000 bytes including its wrapper.

const excerpt = 2000;
const intro =
  "The earlier part of this conversation is replayed below because its agent session could not be resumed; its images are attached in order after this text.";
const pictures = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const key = Symbol.for("opencode.agy.routing");
const host: typeof globalThis & { [key]?: string } = globalThis;
const marker = (host[key] ??= crypto.randomUUID());

export function routingMessage(notice: string): Message {
  return {
    role: "user",
    content: [
      { type: "text", text: notice },
      { type: "text", text: marker },
    ],
  };
}

function routing(message: LanguageModelV3Message) {
  if (message.role !== "user" || message.content.length !== 2) return false;
  const tag = message.content[1];
  return tag.type === "text" && tag.text === marker;
}

export function plan(prompt: LanguageModelV3Prompt, owner: string | undefined): Plan {
  const turns = prompt.filter((message) => message.role !== "system");
  const system = prompt
    .flatMap((message) => (message.role === "system" ? [message.content.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
  const users = turns.filter((message) => message.role === "user");
  const texts = users.map(text);
  const full = blocks(turns);
  const meta = (session: string) =>
    owner === undefined ? undefined : { session, owner, users: texts.length, digest: digest(texts) };
  const answered = turns.findLastIndex((message) => message.role === "assistant");
  const results = turns
    .slice(answered + 1)
    .flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) =>
            part.type === "tool-result" ? [{ id: part.toolCallId, name: part.toolName, output: part.output }] : [],
          )
        : [],
    );
  const known = owner === undefined ? undefined : find(turns[answered], owner, texts);
  if (!known) return { system, results, next: full, full, meta };
  const fresh = users.slice(known.users);
  const next = fresh.length ? blocks(fresh) : results.length ? [] : blocks(users.slice(-1));
  return { known, system, results, next, full, meta };
}

function find(message: LanguageModelV3Message | undefined, owner: string, users: string[]) {
  if (message?.role !== "assistant") return undefined;
  for (const part of message.content.toReversed()) {
    const meta = part.providerOptions?.agy as Partial<Meta> | undefined;
    if (meta?.owner !== owner || typeof meta.session !== "string" || typeof meta.users !== "number") continue;
    if (meta.users > users.length || meta.digest !== digest(users.slice(0, meta.users))) return undefined;
    return { session: meta.session, users: meta.users };
  }
  return undefined;
}

function digest(users: string[]) {
  return Bun.hash(users.join("\u0000")).toString(36);
}

function text(message: LanguageModelV3Message) {
  if (message.role === "system") return message.content;
  if (routing(message) && message.content[0].type === "text") return message.content[0].text;
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

function blocks(turns: LanguageModelV3Message[]): Block[] {
  const update = turns.findLast(routing);
  let body = render(turns, update ? Infinity : budget);
  if (update && bytes(quoted(body)) > budget) {
    const head = `${text(update)}\n\n`;
    const rest = turns.filter((message) => !routing(message));
    body = head + render(rest, budget - bytes(quoted(head)));
  }
  return [{ type: "text", text: body }, ...turns.flatMap(images)];
}

function render(turns: LanguageModelV3Message[], limit: number) {
  const at = turns.findLastIndex((message) => message.role !== "user") + 1;
  if (at) return replay(turns.slice(0, at), turns.slice(at).map(text).join("\n\n"), limit);
  const parts = turns.map(text);
  const joined = parts.join("\n\n");
  if (bytes(joined) <= limit || parts.length < 2) return joined;
  const last = parts[parts.length - 1];
  const kept = fit(parts.slice(0, -1), limit - bytes(last) - 2);
  return [...kept, last].join("\n\n");
}

function images(message: LanguageModelV3Message): Block[] {
  if (message.role !== "user") return [];
  return message.content.flatMap((part) => {
    if (part.type !== "file" || !pictures.has(part.mediaType) || part.data instanceof URL) return [];
    const data = typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64");
    return [{ type: "image", data, mimeType: part.mediaType }];
  });
}

function replay(turns: LanguageModelV3Message[], latest: string, limit: number) {
  const lines = turns.flatMap((message) => {
    if (message.role === "user") return [["[user]", text(message), ...images(message).map(() => "[image]")].join("\n")];
    if (message.role === "system") return [];
    return message.content.flatMap((part) => {
      if (part.type === "text" && part.text.trim()) return [`[${message.role}]\n${part.text}`];
      if (part.type === "tool-call") return [call(part.toolName, part.input)];
      if (part.type === "tool-result") return [result(part.toolName, part.output)];
      return [];
    });
  });
  const full = [intro, ...lines, "[latest message]", latest].join("\n\n");
  if (bytes(full) <= limit || lines.length === 0) return full;
  const kept = fit(lines, limit - bytes([intro, "[latest message]", latest].join("\n\n")) - 2);
  return [intro, ...kept, "[latest message]", latest].join("\n\n");
}

function fit(lines: string[], room: number): string[] {
  if (room <= 0) return [];
  if (lines.length === 1) {
    const only = clipBytes(lines[0], room);
    return only ? [only] : [];
  }
  // The first entry may hold a compaction summary.
  const [first, ...rest] = lines;
  const restBytes = bytes(rest.join("\n\n"));
  const head = clipBytes(first, Math.max(Math.floor(room / 3), room - 2 - restBytes));
  const headBytes = bytes(head);
  const tail: string[] = [];
  let used = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    const entry = rest[i];
    const next = tail.length === 0 ? bytes(entry) : bytes(entry) + 2 + used;
    const gap = i > 0 ? 2 + bytes(omitted(i)) : 0;
    if (headBytes + gap + 2 + next > room) break;
    tail.unshift(entry);
    used = next;
  }
  const dropped = rest.length - tail.length;
  if (tail.length > 0) return dropped > 0 ? [head, omitted(dropped), ...tail] : [head, ...tail];
  const note = rest.length > 1 ? omitted(rest.length - 1) : undefined;
  const left = room - headBytes - (note ? 2 + bytes(note) : 0) - 2;
  if (left > 0) {
    const newest = clipBytes(rest[rest.length - 1], left);
    return note ? [head, note, newest] : [head, newest];
  }
  const all = omitted(lines.length);
  return bytes(all) <= room ? [all] : [];
}

function omitted(count: number) {
  return `[${count} earlier ${count === 1 ? "entry" : "entries"} omitted to fit agy's prompt limit]`;
}

function bytes(value: string) {
  return Buffer.byteLength(value);
}

export function sliceUtf8(value: string, max: number) {
  const raw = Buffer.from(value);
  if (raw.length <= max) return value;
  if (max <= 0) return "";
  let end = max;
  if (raw[end] >= 0x80 && raw[end] < 0xc0) {
    while (end > 0 && raw[end - 1] >= 0x80 && raw[end - 1] < 0xc0) end--;
    if (end > 0) end--;
  }
  return raw.subarray(0, end).toString();
}

function clipBytes(value: string, max: number) {
  if (bytes(value) <= max) return value;
  if (max <= 3) return sliceUtf8(value, max);
  return `${sliceUtf8(value, max - 3)}…`;
}

export function hosted(message: Message) {
  return (
    message.role === "assistant" &&
    message.content.some((part) => (part.type === "tool-call" || part.type === "tool-result") && part.providerExecuted)
  );
}

export function flatten(messages: Message[], agy: Set<string>): Message[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || message.id === undefined || !agy.has(message.id) || !hosted(message))
      return message;
    const content = message.content.map((part) => {
      if (part.type === "tool-call" && part.providerExecuted)
        return { type: "text" as const, text: call(part.name, part.input) };
      if (part.type === "tool-result" && part.providerExecuted)
        return { type: "text" as const, text: result(part.name, part.result) };
      return part;
    });
    return { id: message.id, role: message.role, content, providerMetadata: message.providerMetadata };
  });
}

function call(name: string, input: unknown) {
  return `[tool call ${name}]\n${clip(JSON.stringify(input) ?? "")}`;
}

function result(name: string, value: { type: string; value?: unknown; reason?: string }) {
  return `[tool result ${name}]\n${clip(output(value))}`;
}

function output(value: { type: string; value?: unknown; reason?: string }) {
  if (typeof value.value === "string") return value.value;
  return JSON.stringify(value.value ?? value.reason ?? value.type) ?? "";
}

function clip(value: string) {
  return value.length > excerpt ? `${value.slice(0, excerpt)}…` : value;
}
