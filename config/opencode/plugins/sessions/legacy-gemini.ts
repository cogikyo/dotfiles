// Flattens retired `gemini` bridge tool calls to text so other providers don't throw InvalidRequestError; delete once those sessions compact or archive.
import type { Message } from "@opencode/ai/effect";

const excerpt = 2000;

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
