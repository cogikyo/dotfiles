import type { LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Message } from "@opencode/ai/effect";
import type { Block } from "./session.ts";

export type Meta = { session: string; owner: string; users: number; digest: string };

export type Plan = {
  known?: { session: string; users: number };
  next: Block[];
  full: Block[];
  meta: (session: string) => Meta | undefined;
};

const excerpt = 2000;
const pictures = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function plan(prompt: LanguageModelV3Prompt, owner: string | undefined): Plan {
  const turns = prompt.filter((message) => message.role !== "system");
  const users = turns.filter((message) => message.role === "user");
  const texts = users.map(text);
  const last = turns.findLastIndex((message) => message.role === "assistant");
  const latest = turns.slice(last + 1).filter((message) => message.role === "user");
  const full: Block[] =
    last === -1
      ? blocks(users)
      : [
          { type: "text", text: replay(turns.slice(0, last + 1), latest.map(text).join("\n\n")) },
          ...users.flatMap(images),
        ];
  const meta = (session: string) =>
    owner === undefined ? undefined : { session, owner, users: texts.length, digest: digest(texts) };
  const known = owner === undefined ? undefined : find(turns, owner, texts);
  if (!known) return { next: full, full, meta };
  const fresh = users.slice(known.users);
  return { known, next: blocks(fresh.length ? fresh : users.slice(-1)), full, meta };
}

function find(turns: LanguageModelV3Message[], owner: string, users: string[]) {
  for (const message of turns.toReversed()) {
    if (message.role !== "assistant") continue;
    for (const part of message.content.toReversed()) {
      const meta = part.providerOptions?.gemini as Partial<Meta> | undefined;
      if (meta?.owner !== owner || typeof meta.session !== "string" || typeof meta.users !== "number") continue;
      if (meta.users > users.length || meta.digest !== digest(users.slice(0, meta.users))) return undefined;
      return { session: meta.session, users: meta.users };
    }
  }
  return undefined;
}

function digest(users: string[]) {
  return Bun.hash(users.join("\u0000")).toString(36);
}

function text(message: LanguageModelV3Message) {
  if (message.role === "system") return message.content;
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

function blocks(users: LanguageModelV3Message[]): Block[] {
  return [{ type: "text", text: users.map(text).join("\n\n") }, ...users.flatMap(images)];
}

function images(message: LanguageModelV3Message): Block[] {
  if (message.role !== "user") return [];
  return message.content.flatMap((part) => {
    if (part.type !== "file" || !pictures.has(part.mediaType) || part.data instanceof URL) return [];
    const data = typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64");
    return [{ type: "image", data, mimeType: part.mediaType }];
  });
}

function replay(turns: LanguageModelV3Message[], latest: string) {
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
  return [
    "The earlier part of this conversation is replayed below because its agent session could not be resumed; its images are attached in order after this text.",
    ...lines,
    "[latest message]",
    latest,
  ].join("\n\n");
}

export function hosted(message: Message) {
  return (
    message.role === "assistant" &&
    message.content.some((part) => (part.type === "tool-call" || part.type === "tool-result") && part.providerExecuted)
  );
}

export function flatten(messages: Message[], gemini: Set<string>): Message[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || message.id === undefined || !gemini.has(message.id) || !hosted(message))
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
  return `[tool call ${name}]\n${clip(JSON.stringify(input))}`;
}

function result(name: string, value: { type: string; value?: unknown; reason?: string }) {
  return `[tool result ${name}]\n${clip(output(value))}`;
}

function output(value: { type: string; value?: unknown; reason?: string }) {
  if (typeof value.value === "string") return value.value;
  return JSON.stringify(value.value ?? value.reason ?? value.type);
}

function clip(value: string) {
  return value.length > excerpt ? `${value.slice(0, excerpt)}…` : value;
}
