import { Form } from "@opencode/schema/form";
import type { SessionMessage } from "@opencode/schema/session-message";
import type { Tool } from "@opencode/schema/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { fences, parse, titled, topic } from "./parse.ts";
import { Choice, Proposal } from "./rpc.ts";
import { start, type Flow } from "./state.ts";
import { proposal } from "./summary.ts";

export function latest(messages: readonly SessionMessage.Info[]) {
  for (const message of messages.toReversed()) {
    if (message.type === "idle" || message.type === "user" || message.type === "compaction") break;
    if (message.type !== "assistant") continue;
    for (const part of message.content.toReversed()) {
      if (part.type !== "text") continue;
      const fence = fences(part.text).at(-1);
      if (!fence) continue;
      if (fence.partial) throw new Error("Finish the latest workflow fence before proposing it.");
      return fence.text;
    }
  }
  throw new Error("Write a complete ```workflow fence in your reply before proposing it.");
}

export function offer(before: Flow | undefined, source: string) {
  const next = start(before, source);
  const parsed = parse(source);
  const { title, steps } = parsed;
  for (const headline of [title, ...steps.map((step) => step.headline)]) {
    if (topic(headline) === headline && Bun.stringWidth(headline) > titled)
      throw new Error(`Give "${headline}" a short title of at most ${titled} cells before ": ".`);
  }
  const card = proposal(parsed);
  const seats = steps
    .flatMap(({ n, owner }) => {
      if (owner.kind !== "lane") return [];
      const [provider_id, model_id, extra] = (owner.model ?? "").split("/");
      if (extra !== undefined) throw new Error(`Step ${n} needs provider/model[#variant].`);
      return [{ n, provider_id, model_id, ...(owner.variant && { variant: owner.variant }) }];
    })
    .toSorted((a, b) => a.n - b.n);
  const id = Form.ID.create();
  const workflow = Schema.decodeUnknownSync(Proposal)({ id, base: before?.rev ?? 0, card, seats });
  if (!Number.isSafeInteger(next.rev) || (before && before.rev < 1)) throw new Error("Invalid base revision.");
  return { before, after: { ...next, approval: id }, workflow };
}

export function form({ sessionID, messageID, id }: Tool.Context, workflow: Proposal): Form.Info {
  const title = "Workflow";
  return {
    id: Form.ID.make(workflow.id),
    sessionID,
    title,
    metadata: { kind: "workflow", tool: { messageID, id }, workflow },
    fields: [
      {
        key: "q0",
        type: "string",
        custom: true,
        title,
        description: "Review this workflow before running it.",
        options: [
          { value: "hold", label: "Not now" },
          { value: `run:${workflow.id}`, label: "Run this version" },
        ],
      },
    ],
  };
}

const Revision = Schema.Struct({
  edits: Schema.Array(Choice),
  context: Schema.optionalKey(Schema.String),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Revision), { onExcessProperty: "error" });

export function decision(workflow: Proposal, answer: Form.Answer) {
  const text = answer.q0;
  if (Object.keys(answer).length !== 1 || typeof text !== "string" || text === "hold" || !text.trim()) return;
  if (text === `run:${workflow.id}`) return "run";
  if (!text.isWellFormed() || text.includes("\0") || Buffer.byteLength(text) > 32 * 1024) return;
  return revision(workflow, text) ?? { edits: [], context: text };
}

function revision(workflow: Proposal, text: string) {
  const parsed = decode(text);
  if (Option.isNone(parsed)) return;
  const { edits, context } = parsed.value;
  if (context !== undefined && (!context.isWellFormed() || context.includes("\0") || !context.trim())) return;
  if (!edits.length && !context) return;
  for (const [index, edit] of edits.entries()) {
    const current = workflow.seats.find(({ n }) => n === edit.n);
    if (!current || isDeepStrictEqual(current, edit) || edit.n <= (edits[index - 1]?.n ?? 0)) return;
  }
  return { edits, context };
}
