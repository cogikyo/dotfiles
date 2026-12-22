import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { read } from "../mail/mail.ts";
import { fences, parse, tagged, tagline, titled, topic } from "./parse.ts";
import type { Draft } from "./review.ts";
import { Choice, Proposal } from "./rpc.ts";
import { looks } from "./stake.ts";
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

export type Propose = {
  readonly propose: string;
  readonly ready?: boolean;
};

export type Offer = ReturnType<typeof offer> & {
  context: Pick<Tool.Context, "sessionID" | "messageID" | "id" | "agent">;
  fenceID: string;
  busy: number;
  input: Draft["input"];
};

export type Start = "run" | "drive";

export type Decision =
  | { readonly kind: "run" }
  | { readonly kind: "drive" }
  | { readonly kind: "recheck" }
  | { readonly kind: "delay"; readonly reason?: string }
  | { readonly kind: "dismiss" }
  | { readonly kind: "revise"; readonly edits: readonly Choice[]; readonly context?: string };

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

const proposes = Schema.is(Schema.Struct({ propose: Schema.String }));

function unwrap(plan: string) {
  return fences(plan).at(-1) ?? { text: plan, partial: false };
}

export function latest(plan: string, messageID: string, messages: readonly Message[], prior?: Offer) {
  const { text, partial } = unwrap(plan);
  if (partial || !text.trim())
    throw new Error("The plan is empty or cut off. Pass the whole plan as the `propose` string.");
  if (prior) {
    const index = messages.findIndex((message) => message.id === messageID);
    const call = messages.findIndex((message) => message.id === prior.context.messageID);
    const edit = messages.slice(call + 1, index).some((message) => message.type === "user");
    if (call < 0 || call >= index || (!edit && text === prior.after.source))
      throw new Error("A workflow is already pending.");
  }
  const parsed = parse(text);
  if (!parsed.stake)
    throw new Error(
      "The workflow summary line (right after the title) must open with `Focus · `, `Draft · `, `Land · `, or `Ship · ` followed by what could go wrong and what the work achieves (for example, `Land · A bad rule would reach every session, but one revert undoes it.`). `1:1` work has no workflow card. Call workflow again with the full revised plan as the `propose` string.",
    );
  const tag = tagline(parsed.title);
  const size = Bun.stringWidth(tag);
  if (size > tagged)
    throw new Error(
      `The workflow tagline "${tag}" is ${size} cells; the limit is ${tagged}. Keep only the main idea (for example, "stop the redirect loop"), move the rest to the summary, and call workflow again with the full plan.`,
    );
  for (const { n, line, owner } of parsed.steps) {
    if (owner.kind === "lane" && owner.lane && /[[\]]/.test(owner.lane))
      throw new Error(
        `Step ${n} (line ${line}): lane name cannot contain brackets. Use a bare lane name without brackets before the model, or omit it for a one-shot.`,
      );
  }
  return text;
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

export function submitted(entry: Offer, messages: readonly Message[]) {
  const index = messages.findIndex((message) => message.id === entry.context.messageID);
  if (index < 0) return;
  const message = messages[index];
  if (message.type !== "assistant" || message.agent !== entry.context.agent) return;
  const tools = message.content?.filter((part) => part.type === "tool");
  if (tools?.length !== 1 || !matches(entry, tools[0])) return;
  if (submittedPlan(messages, index, entry.context.id, entry.fenceID) === entry.after.source) return index;
}

export function submittedPlan(messages: readonly Message[], index: number, callID: string, fenceID: string) {
  const { id, content } = messages[index];
  const input = content?.find((part) => part.type === "tool" && part.id === callID)?.state?.input;
  if (proposes(input)) return id === fenceID ? unwrap(input.propose).text : undefined;
  const found = draft(messages.slice(0, index + 1));
  if (found && !found.partial && found.id === fenceID) return found.text;
}

function matches(entry: Offer, part: Part) {
  const metadata = { handoff: "workflow", workflow: entry.workflow };
  return (
    part.name === "workflow" &&
    !part.executed &&
    part.id === entry.context.id &&
    part.state?.status === "completed" &&
    isDeepStrictEqual(part.state.input, entry.input) &&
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

function followups(sessionID: string, messages: readonly Message[]) {
  let idle: string | undefined;
  let resumed = false;
  let mailed = false;
  for (const message of messages) {
    if (control(message)) continue;
    if (message.type === "synthetic" && routine(sessionID, message.id, message.metadata)) {
      mailed = true;
      if (idle) resumed = true;
      idle = undefined;
    } else if (idle) return;
    else if (message.type === "idle" && message.outcome === "succeeded") idle = message.id;
    else if (!followup(message)) return;
  }
  return { idle, mailed, resumed };
}

export function trace(entry: Offer, messages: readonly Message[], busy: number, queued = false) {
  const call = submitted(entry, messages);
  if (call === undefined) return;
  const state = followups(entry.context.sessionID, messages.slice(call + 1));
  if (!state) return;
  const { idle, mailed, resumed } = state;
  if (resumed ? busy <= entry.busy : busy !== entry.busy && !(idle && queued && busy > entry.busy)) return;
  return { idle, mailed };
}

export function offer(before: Flow | undefined, source: string, id = Form.ID.create()) {
  const next = start(before, source);
  const parsed = parse(source);
  const { title, stake, steps } = parsed;
  const prior = before && parse(before.source).stake;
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
  const workflow = Schema.decodeUnknownSync(Proposal)({
    id,
    base: before?.rev ?? 0,
    ...(stake && prior && prior !== stake && { was: prior }),
    card,
    seats,
  });
  if (!Number.isSafeInteger(next.rev) || (before && before.rev < 1)) throw new Error("Invalid base revision.");
  return { before, after: { ...next, approval: id }, workflow };
}

export function form({ sessionID, messageID, id }: Offer["context"], workflow: Proposal, ready = false): Form.Info {
  const title = "Workflow";
  const { stake } = workflow.card;
  const go = stake ? looks[stake].action : "Run this";
  const run = { value: `run:${workflow.id}`, label: ready ? `${go} (Recommended)` : go };
  const drive = { value: `drive:${workflow.id}`, label: stake ? "Drive" : "Drive this" };
  const recheck = { value: `recheck:${workflow.id}`, label: ready ? "Double-check" : "Double-check (Recommended)" };
  const delay = { value: `delay:${workflow.id}`, label: "Delay" };
  const dismiss = { value: `dismiss:${workflow.id}`, label: "Dismiss" };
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
        options: ready ? [run, drive, recheck, delay, dismiss] : [recheck, run, drive, delay, dismiss],
      },
    ],
  };
}

const Revision = Schema.Struct({
  edits: Schema.Array(Choice),
  context: Schema.optionalKey(Schema.String),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Revision), { onExcessProperty: "error" });

const Delayed = Schema.Struct({
  delay: Schema.String,
  reason: Schema.String,
});
const decodeDelay = Schema.decodeUnknownOption(Schema.fromJsonString(Delayed), { onExcessProperty: "error" });

const reserved = /^(?:run|drive|recheck|delay|dismiss):frm_[A-Za-z0-9_-]+$/;

export function decision(workflow: Proposal, answer: Form.Answer): Decision | undefined {
  const text = answer.q0;
  if (Object.keys(answer).length !== 1 || typeof text !== "string" || !text.trim()) return;
  if (text === `run:${workflow.id}`) return { kind: "run" };
  if (text === `drive:${workflow.id}`) return { kind: "drive" };
  if (text === `recheck:${workflow.id}`) return { kind: "recheck" };
  if (text === `delay:${workflow.id}`) return { kind: "delay" };
  if (text === `dismiss:${workflow.id}`) return { kind: "dismiss" };
  const trimmed = text.trim();
  if (
    trimmed === `run:${workflow.id}` ||
    trimmed === `drive:${workflow.id}` ||
    trimmed === `recheck:${workflow.id}` ||
    trimmed === `delay:${workflow.id}` ||
    trimmed === `dismiss:${workflow.id}` ||
    reserved.test(trimmed)
  )
    return;
  if (!text.isWellFormed() || text.includes("\0") || Buffer.byteLength(text) > 32 * 1024) return;
  const deferred = delayed(workflow, text);
  if (deferred) return deferred;
  const changed = revision(workflow, text);
  return changed ? { kind: "revise", ...changed } : { kind: "revise", edits: [], context: text };
}

export type Note = {
  readonly state: "interrupted" | "blocked" | "withdrawn" | "dismissed" | "delayed" | "recheck" | "revise";
  readonly description: string;
  readonly text: string;
  readonly resume?: false;
};

export const INTERRUPTED_NOTICE = "Workflow review interrupted. Not started. Ask for a fresh review.";

export function interruptedNote(): Note {
  return {
    state: "interrupted",
    description: INTERRUPTED_NOTICE,
    text: "The workflow review was interrupted. No start was confirmed. Do not repeat the offer automatically. If the user returns to it, propose the full plan again for a fresh Run or Drive.",
    resume: false,
  };
}

export function blockedNote(reason: string): Note {
  return {
    state: "blocked",
    description: "Workflow not started",
    text: `Workflow not started: ${reason} Tell the user why. This approval is spent. Pass any corrected plan in full as the propose string of a lone workflow call and end the turn for a fresh Run or Drive.`,
  };
}

export function dismissedNote(): Note {
  return {
    state: "dismissed",
    description: "Dismissed workflow",
    text: "The user dismissed this workflow proposal. Nothing started. Do not offer it again automatically unless the user returns to it.",
    resume: false,
  };
}

export function withdrawnNote(message?: string): Note {
  return {
    state: "withdrawn",
    description: INTERRUPTED_NOTICE,
    text: message
      ? `The pending workflow offer was cancelled by the client (${JSON.stringify(message)}), not dismissed by the user. Nothing started. Reassess before proposing again for a fresh Run or Drive.`
      : "The pending workflow offer was withdrawn before it could settle because another event intervened (not user dismissal). Nothing started. Handle what changed first, then reassess before proposing again for a fresh Run or Drive.",
    resume: false,
  };
}

export function choiceNote(choice: Exclude<Decision, { readonly kind: Start }>): Note {
  if (choice.kind === "recheck")
    return {
      state: "recheck",
      description: "Double-check workflow",
      text: "The user asked to double-check before running this workflow. Nothing started and this grants no approval. Recheck what could make this plan stale or blocked—such as branch or worktree state, active deploys or locks when relevant, and model availability for pinned seats—then pass the full plan as the propose string of a lone workflow call (with ready: true if ready; omit it if still uncertain) and end the turn for a fresh Run or Drive.",
    };
  if (choice.kind === "delay")
    return {
      state: "delayed",
      description: "Delayed workflow",
      text: choice.reason
        ? `The user delayed this workflow proposal. Nothing started. Reason: ${JSON.stringify(choice.reason)}. Leave chat open without repeating immediately or setting a timer. Reassess on a later useful turn before proposing again for a fresh Run or Drive.`
        : "The user delayed this workflow proposal without a reason. Nothing started. Leave chat open without repeating immediately or setting a timer. Reassess on a later useful turn before proposing again for a fresh Run or Drive.",
      resume: false,
    };
  if (choice.kind === "dismiss") return dismissedNote();
  const request = {
    edits: choice.edits,
    ...(choice.context !== undefined && { context: choice.context }),
  };
  return {
    state: "revise",
    description: "Workflow changes requested",
    text: `The user requested changes, not execution. Explain any unavailable choice to the user. Apply the requested changes, pass the full revised plan as the propose string of a lone workflow call (with ready: true when ready) and end the turn for a fresh Run or Drive. Request: ${JSON.stringify(request)}`,
  };
}

function delayed(workflow: Proposal, text: string): { readonly kind: "delay"; readonly reason: string } | undefined {
  const parsed = decodeDelay(text);
  if (Option.isNone(parsed)) return;
  const { delay, reason } = parsed.value;
  if (delay !== workflow.id || !reason.isWellFormed() || reason.includes("\0") || !reason.trim()) return;
  return { kind: "delay", reason: reason.trim() };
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
