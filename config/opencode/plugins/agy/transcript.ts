import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createPatch, FILE_HEADERS_ONLY } from "diff";
import { bridged } from "./calls.ts";
import type { Meta } from "./history.ts";
import { closed, type Update } from "./session.ts";

type Shown = string | { type: "text"; value: string };

const running = "Still running when this step closed, so its output is not in this row.";

type Block = { kind: "text" | "reasoning"; id: string };

export class Transcript {
  emit: (part: LanguageModelV3StreamPart) => void = () => {};
  compacted: () => void = () => {};
  meta: Meta | undefined;
  text = "";
  calls = 0;
  used: number | undefined;
  readonly notices: string[] = [];
  private open: Block | undefined;
  private blocks = 0;
  private readonly tools = new Map<string, { name: string; settled: boolean }>();

  update(update: Update) {
    const kind =
      update.sessionUpdate === "agent_message_chunk"
        ? "text"
        : update.sessionUpdate === "agent_thought_chunk"
          ? "reasoning"
          : undefined;
    if (kind) return this.chunk(kind, update.content);
    if (update.sessionUpdate === "usage_update") {
      const used = update.used;
      const before = this.used ?? 0;
      this.used = typeof used === "number" && Number.isInteger(used) && used > 0 ? used : undefined;
      if (this.used && this.used < before / 2) this.compacted();
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    if (!update.toolCallId || bridged(update.name)) return;
    this.call(update);
    if (closed(update.status)) this.settle(update.toolCallId, result(update), update.status === "failed");
  }

  say(text: string) {
    this.chunk("text", { text });
  }

  end(cancelled?: string) {
    for (const [id, tool] of this.tools) {
      if (tool.settled) continue;
      if (cancelled) this.settle(id, cancelled, true);
      else if (tool.name === "run_command") this.settle(id, running, false);
      else this.settle(id, "The agent reported no result", true);
    }
    this.close();
  }

  private chunk(kind: Block["kind"], content: unknown) {
    const delta = object(content) && typeof content.text === "string" ? content.text : "";
    if (!delta) return;
    if (kind === "text" && delta.trimStart().startsWith("⚠")) {
      this.notices.push(delta.trim());
      kind = "reasoning";
    }
    if (this.open?.kind !== kind) {
      this.close();
      this.open = { kind, id: String(this.blocks++) };
      this.emit({ type: `${kind}-start`, id: this.open.id, providerMetadata: this.metadata() });
    }
    if (kind === "text") this.text += delta;
    this.emit({ type: `${kind}-delta`, id: this.open.id, delta });
  }

  private close() {
    if (this.open) this.emit({ type: `${this.open.kind}-end`, id: this.open.id });
    this.open = undefined;
  }

  call(update: Update & { toolCallId?: string }) {
    const id = update.toolCallId!;
    if (this.tools.has(id)) return;
    const name = update.name ?? update.kind ?? "tool";
    this.close();
    this.tools.set(id, { name, settled: false });
    this.calls++;
    this.emit({
      type: "tool-call",
      toolCallId: id,
      toolName: name,
      input: JSON.stringify({ title: update.title, ...(object(update.rawInput) ? update.rawInput : undefined) }),
      providerExecuted: true,
      providerMetadata: this.metadata(),
    });
  }

  request(id: string, name: string, input: Record<string, unknown>) {
    this.close();
    this.calls++;
    this.emit({
      type: "tool-call",
      toolCallId: id,
      toolName: name,
      input: JSON.stringify(input),
      providerMetadata: this.metadata(),
    });
  }

  settle(id: string, value: Shown, error: boolean) {
    const tool = this.tools.get(id);
    if (!tool || tool.settled) return;
    tool.settled = true;
    this.emit({
      type: "tool-result",
      toolCallId: id,
      toolName: tool.name,
      result: value,
      isError: error,
    });
  }

  private metadata() {
    return this.meta ? { agy: this.meta } : undefined;
  }
}

function result(update: Update): Shown {
  const items: { type?: string; content?: { text?: string }; path?: string; oldText?: string; newText?: string }[] =
    Array.isArray(update.content) ? update.content : [];
  const diffs = items.flatMap((item) =>
    item.type === "diff" && item.path ? [diff(item.path, item.oldText ?? "", item.newText ?? "")] : [],
  );
  if (diffs.length) return { type: "text", value: diffs.join("\n") };
  const texts = items.flatMap((item) => (item.type === "content" && item.content?.text ? [item.content.text] : []));
  if (texts.length) return texts.join("\n");
  if (update.rawOutput !== undefined) return JSON.stringify(update.rawOutput);
  return update.status ?? "done";
}

function diff(file: string, before: string, after: string) {
  const patch = createPatch(file, before, after, "", "", {
    context: 3,
    headerOptions: FILE_HEADERS_ONLY,
    timeout: 200,
  });
  return patch ?? `diff of ${file}, too large to show`;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
