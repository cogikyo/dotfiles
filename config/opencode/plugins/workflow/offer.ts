import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { read } from "../mail/mail.ts";
import { fences, parse, titled, topic } from "./parse.ts";
import { Choice, Proposal } from "./rpc.ts";
import { start, type Flow } from "./state.ts";
import { proposal } from "./summary.ts";

type Part = {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly executed?: boolean;
  readonly state?: { readonly status: string; readonly input?: unknown; readonly metadata?: unknown };
};

export type Message = {
  readonly id: string;
  readonly type: string;
  readonly agent?: string;
  readonly outcome?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: readonly Part[];
};

export type Offer = ReturnType<typeof offer> & {
  context: Tool.Context;
  fenceID: string;
  busy: number;
};

function control({ type, agent, metadata }: Message) {
  return (
    type === "model-switched" ||
    (type === "agent-switched" && agent === "collab") ||
    (type === "system" && metadata?.notice === "instructions")
  );
}

function fence(message: Message) {
  for (const part of message.content?.toReversed() ?? []) {
    if (part.type !== "text" || !part.text) continue;
    const found = fences(part.text).at(-1);
    if (found) return found;
  }
}

function draft(messages: readonly Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (control(message)) continue;
    if (message.type !== "assistant" || message.agent !== "collab") return;
    const found = fence(message);
    if (found) return { ...found, index: i, id: message.id };
  }
}

export function latest(messages: readonly Message[], prior?: Offer) {
  const found = draft(messages);
  if (!found) throw new Error("Write a complete ```workflow fence in your reply before proposing it.");
  if (found.partial) throw new Error("Finish the latest workflow fence before proposing it.");
  if (prior) {
    const call = messages.findIndex((message) => message.id === prior.context.messageID);
    const edit = messages.slice(call + 1, found.index).some((message) => message.type === "user");
    if (call < 0 || call >= found.index || (!edit && found.text === prior.after.source))
      throw new Error("A workflow is already pending.");
  }
  return { source: found.text, fenceID: found.id };
}

export function routine(sessionID: string, id: string, metadata: unknown) {
  const mail = read(metadata);
  return (
    mail?.kind === "info" &&
    mail.id === id &&
    mail.to === sessionID &&
    mail.from !== sessionID &&
    !mail.urgent &&
    !mail.completed
  );
}

function submitted(entry: Offer, messages: readonly Message[]) {
  const index = messages.findIndex((message) => message.id === entry.context.messageID);
  if (index < 0) return;
  const message = messages[index];
  if (message.type !== "assistant" || message.agent !== entry.context.agent) return;
  const tools = message.content?.filter((part) => part.type === "tool");
  if (tools?.length !== 1 || !matches(entry, tools[0])) return;
  const found = draft(messages.slice(0, index + 1));
  if (found && !found.partial && found.id === entry.fenceID && found.text === entry.after.source) return index;
}

function matches(entry: Offer, part: Part) {
  const metadata = { handoff: "workflow", workflow: entry.workflow };
  return (
    part.name === "workflow" &&
    !part.executed &&
    part.id === entry.context.id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, { propose: true }) &&
    (isDeepStrictEqual(part.state.metadata, metadata) ||
      isDeepStrictEqual(part.state.metadata, { ...metadata, truncated: false }))
  );
}

function followup(message: Message) {
  return (
    message.type === "assistant" &&
    message.agent === "collab" &&
    !fence(message) &&
    !message.content?.some((part) => part.type === "tool")
  );
}

export function trace(entry: Offer, messages: readonly Message[], busy: number) {
  const call = submitted(entry, messages);
  if (call === undefined) return;
  let idle: string | undefined;
  let resumed = false;
  let mailed = false;
  for (const message of messages.slice(call + 1)) {
    if (control(message)) continue;
    if (message.type === "synthetic" && routine(entry.context.sessionID, message.id, message.metadata)) {
      mailed = true;
      if (idle) resumed = true;
      idle = undefined;
    } else if (idle) return;
    else if (message.type === "idle" && message.outcome === "succeeded") idle = message.id;
    else if (!followup(message)) return;
  }
  if (resumed ? busy <= entry.busy : busy !== entry.busy) return;
  return { idle, mailed };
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
