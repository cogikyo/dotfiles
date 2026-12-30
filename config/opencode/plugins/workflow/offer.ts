import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { read } from "../mail/mail.ts";
import { digest, goable, picked, type Item } from "../publish/item.ts";
import { ballot } from "../publish/offer.ts";
import { fences, parse, tagged, tagline, titled, topic } from "./parse.ts";
import type { Draft, Result } from "./review.ts";
import { Choice, Proposal } from "./rpc.ts";
import { picks } from "./seats.ts";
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

export type Propose = Draft["input"] & { readonly propose: string };

export type Offer = ReturnType<typeof offer> & {
  context: Pick<Tool.Context, "sessionID" | "messageID" | "id" | "agent">;
  fenceID: string;
  busy: number;
  input: Draft["input"];
};

export type Decision =
  | {
      readonly kind: "run";
      readonly focus: boolean;
      readonly goes: readonly string[];
      readonly edits?: readonly Choice[];
    }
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

const proposes = Schema.is(Schema.Struct({ propose: Schema.String }));

function unwrap(plan: string) {
  return fences(plan).at(-1) ?? { text: plan, partial: false };
}

export function latest(plan: string, open?: string) {
  const text = vet(plan);
  if (text === open) throw new Error("A workflow is already pending.");
  return text;
}

export function vet(plan: string, changing?: Flow) {
  const { text, partial } = unwrap(plan);
  if (partial || !text.trim()) throw new Error("The plan is empty or cut off. Pass the whole plan as one string.");
  const parsed = parse(text);
  if (!parsed.stake || (parsed.stake === "focus" && (!changing || parse(changing.source).stake !== "focus")))
    throw new Error(
      "The workflow summary line (right after the title) must open with `Draft · `, `Land · ` or `Ship · ` followed by what could go wrong and what the work achieves. Focus is a choice on the card. Call workflow again with the full corrected plan.",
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

function routine(sessionID: string, id: string, metadata: unknown) {
  const mail = read(metadata);
  return (
    mail?.kind === "info" &&
    mail.id === id &&
    mail.to === sessionID &&
    mail.from !== sessionID &&
    mail.level !== "urgent" &&
    !mail.completed
  );
}

const jobs = ["shell", "codemode", "generate_image", "generate_video"] as const;
const reports = Schema.is(
  Schema.Union([
    Schema.Struct({ source: Schema.Literal("subagent"), childID: Schema.String }),
    Schema.Struct({ source: Schema.Literals(jobs), jobID: Schema.String }),
    Schema.Struct({
      source: Schema.optionalKey(Schema.Literal("automation")),
      automation: Schema.Struct({ id: Schema.String, name: Schema.String }),
    }),
    Schema.Struct({
      source: Schema.Literal("publish"),
      state: Schema.Literals(["answered", "result"]),
      items: Schema.NonEmptyArray(Schema.Unknown),
      decisions: Schema.NonEmptyArray(Schema.Literal("approved")),
    }),
  ]),
);

export function wakes(sessionID: string, metadata: unknown) {
  if (reports(metadata)) return true;
  const mail = read(metadata);
  return mail?.level === "urgent" && !mail.completed && mail.to === sessionID && mail.from !== sessionID;
}

export function expected(sessionID: string, { id, type, metadata }: Pick<Message, "id" | "type" | "metadata">) {
  return type === "synthetic" && (wakes(sessionID, metadata) || routine(sessionID, id, metadata));
}

export function late({ workflow }: Offer, { type, metadata }: Pick<Message, "type" | "metadata">) {
  return (
    type === "synthetic" &&
    metadata?.source === "workflow" &&
    metadata.state === "withdrawn" &&
    metadata.formID !== workflow.id
  );
}

export function submitted(entry: Offer, messages: readonly Message[]) {
  const index = messages.findIndex((message) => message.id === entry.context.messageID);
  if (index < 0) return;
  const message = messages[index];
  if (message.type !== "assistant" || message.agent !== entry.context.agent) return;
  const last = message.content?.findLast((part) => part.type === "tool");
  if (!last || !matches(entry, last)) return;
  if (submittedPlan(message, entry.context.id) === entry.after.source) return index;
}

export function submittedPlan({ content }: Message, callID: string) {
  const input = content?.find((part) => part.type === "tool" && part.id === callID)?.state?.input;
  if (proposes(input)) return unwrap(input.propose).text;
}

export function matches(entry: Offer, part: Part) {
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

function followup(message: Message, previous: Message | undefined) {
  if (message.type === "synthetic" && message.metadata == null)
    return (
      previous?.type === "assistant" &&
      !previous.content?.some((part) => part.type === "tool" || (part.type === "text" && part.text?.trim()))
    );
  return (
    message.type === "assistant" &&
    message.agent === "collab" &&
    !message.content?.some((part) =>
      part.type === "tool"
        ? part.name !== "workflow" || !isDeepStrictEqual(part.state?.input, {})
        : part.type === "text" && part.text && fences(part.text).length > 0,
    )
  );
}

const instructed = Schema.is(Schema.Struct({ instruction: Schema.Struct({ paths: Schema.Array(Schema.String) }) }));

function working({ type, metadata }: Message) {
  return type === "assistant" || type === "compaction" || (type === "synthetic" && instructed(metadata));
}

function followups(entry: Offer, messages: readonly Message[]) {
  let idle: string | undefined;
  let resumed = false;
  let mailed = false;
  let woken = false;
  let turn = false;
  for (const [index, message] of messages.entries()) {
    if (control(message) || late(entry, message) || (turn && working(message))) continue;
    if (message.type === "synthetic" && wakes(entry.context.sessionID, message.metadata)) {
      woken = turn = resumed = mailed = true;
      idle = undefined;
    } else if (message.type === "synthetic" && message.metadata?.notice === "restart") {
      resumed = true;
      idle = undefined;
    } else if (message.type === "synthetic" && routine(entry.context.sessionID, message.id, message.metadata)) {
      mailed = true;
      if (idle) resumed = true;
      idle = undefined;
    } else if (idle) return;
    else if (message.type === "idle" && (turn || message.outcome === "succeeded")) {
      idle = message.id;
      turn = false;
    } else if (!followup(message, messages[index - 1])) return;
  }
  return { idle, mailed, resumed, woken };
}

export function trace(entry: Offer, messages: readonly Message[], busy: number) {
  const call = submitted(entry, messages);
  if (call === undefined) return;
  const state = followups(entry, messages.slice(call + 1));
  if (!state) return;
  const { resumed, ...rest } = state;
  if (resumed ? busy < entry.busy : busy !== entry.busy) return;
  return rest;
}

export function offer(
  before: Flow | undefined,
  source: string,
  id: string = Form.ID.create(),
  summary?: string,
  editable?: Proposal["editable"],
) {
  const next = start(before, source);
  const parsed = parse(source);
  const { title, stake, steps } = parsed;
  const prior = before && parse(before.source).stake;
  for (const headline of [title, ...steps.map((step) => step.headline)]) {
    if (topic(headline) === headline && Bun.stringWidth(headline) > titled)
      throw new Error(`Give "${headline}" a short title of at most ${titled} cells before ": ".`);
  }
  const card = proposal(summary === undefined ? parsed : { ...parsed, summary });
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
    ...(editable && { editable }),
  });
  if (!Number.isSafeInteger(next.rev) || (before && before.rev < 1)) throw new Error("Invalid base revision.");
  return { before, after: { ...next, approval: id }, workflow };
}

const option = (value: string, label: string, first: boolean) => ({
  value,
  label: first ? `${label} (Recommended)` : label,
});

export function form(
  { sessionID, messageID, id }: Offer["context"],
  workflow: Proposal,
  { starts, input: { ready, recommend } }: Pick<Draft, "starts" | "input">,
  items: readonly Item[] = [],
): Form.Info {
  const title = "Workflow";
  const { stake } = workflow.card;
  const go = stake ? looks[stake].action : "Run this";
  const bound = { form: workflow.id, root: sessionID, items };
  const token = items.length ? digest(bound) : workflow.id;
  const run = option(`${items.length ? "start" : "run"}:${token}`, go, !!ready && !recommend);
  const lock = option(`focus:${token}`, looks.focus.action, recommend === "focus");
  const recheck = option(`recheck:${workflow.id}`, "Double-check", !ready);
  const delay = { value: `delay:${workflow.id}`, label: "Delay" };
  const dismiss = { value: `dismiss:${workflow.id}`, label: "Dismiss" };
  const buttons = starts === 2 ? [run, lock] : [run];
  const first = recommend ? [lock, run, recheck] : ready ? [...buttons, recheck] : [recheck, ...buttons];
  const review = {
    key: "q0",
    type: "string" as const,
    custom: true,
    title,
    description: "Review this workflow before running it.",
    options: [...(items.length ? [recheck] : first), delay, dismiss],
  };
  const tail: Form.Fields = workflow.editable ? [{ key: "edits", type: "string", title: "Edits" }, review] : [review];
  return {
    id: Form.ID.make(workflow.id),
    sessionID,
    title,
    metadata: { kind: "workflow", tool: { messageID, id }, workflow, ...(items.length && { offer: 2, items }) },
    fields: items.length
      ? [
          { key: "start", type: "string", title, custom: false, options: buttons },
          {
            key: "go",
            type: "multiselect",
            title: "Go",
            custom: false,
            options: ballot(bound, items.filter(goable), "Ask me"),
          },
          ...tail,
        ]
      : tail,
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

export const startToken = /^(?:run|focus|start):\S*$/;
const reserved = /^(?:drive|recheck|delay|dismiss|ok):\S*$/;

type Shipping = { readonly root: string; readonly items: readonly Item[]; readonly starts?: 2 };

export function decision(
  workflow: Proposal,
  { q0: text, start: begun, go, edits: raw, ...rest }: Form.Answer,
  { root, items, starts }: Shipping,
): Decision | undefined {
  if (Object.keys(rest).length) return;
  const edits = raw === undefined ? undefined : picks(raw, workflow);
  if (raw !== undefined && (!edits || starts !== 2)) return;
  if (begun !== undefined || go !== undefined) {
    const bound = { form: workflow.id, root, items };
    if (!items.length || text !== undefined) return;
    const mark = digest(bound);
    const focus = starts === 2 && begun === `focus:${mark}`;
    if (!focus && begun !== `start:${mark}`) return;
    const goes = go === undefined ? [] : picked(bound, go);
    if (!goes || items.some((item) => goes.includes(item.id) && !goable(item))) return;
    return { kind: "run", focus, goes, ...(edits && { edits }) };
  }
  if (typeof text !== "string" || !text.trim()) return;
  const focus = starts === 2 && text === `focus:${workflow.id}`;
  if (!items.length && (focus || text === `run:${workflow.id}`))
    return { kind: "run", focus, goes: [], ...(edits && { edits }) };
  if (edits) return;
  if (text === `recheck:${workflow.id}`) return { kind: "recheck" };
  if (text === `delay:${workflow.id}`) return { kind: "delay" };
  if (text === `dismiss:${workflow.id}`) return { kind: "dismiss" };
  if (startToken.test(text.trim()) || reserved.test(text.trim())) return;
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

export function unopenedNote(): Note {
  return {
    state: "interrupted",
    description: "Workflow card never opened",
    text: "The workflow card never opened, so the user hasn't seen the plan. Nothing started. Handle anything newer first. If the plan still fits, propose it in full once more in a lone workflow call and end the turn.",
  };
}

export function interruptedNote(): Note {
  return {
    state: "interrupted",
    description: INTERRUPTED_NOTICE,
    text: "The workflow review was cut off before a start took effect. No start was confirmed and no dismissal was recorded. Handle anything newer first. If the user clearly says yes to it in chat, start it with `yes`. Otherwise, if the plan is still wanted, propose it in full once more for the user to start.",
    resume: false,
  };
}

export function blockedNote(reason: string): Note {
  return {
    state: "blocked",
    description: "Workflow not started",
    text: `Workflow not started: ${reason} Tell the user why. This approval is spent. Pass any corrected plan in full as the propose string of a lone workflow call and end the turn for the user to start it.`,
  };
}

export function lateNote(): Note {
  return {
    state: "withdrawn",
    description: "Answer came after the plan was replaced. Nothing started.",
    text: "The user answered a workflow card after this session had replaced or withdrawn that plan. Nothing started from it. Tell the user, and point to the current card if one is open.",
    resume: false,
  };
}

export function dismissedNote(): Note {
  return {
    state: "dismissed",
    description: "Dismissed workflow",
    text: "The user dismissed this workflow proposal. Nothing started. Do not offer the same plan again on your own. If they say what they want instead, revise it and propose that if a plan is still needed.",
    resume: false,
  };
}

export function withdrawnNote(message?: string): Note {
  return {
    state: "withdrawn",
    description: INTERRUPTED_NOTICE,
    text: message
      ? `The pending workflow offer was cancelled by the client (${JSON.stringify(message)}), not dismissed by the user. Nothing started. Reassess before proposing it again for the user to start.`
      : "The pending workflow offer was withdrawn before it could settle because another event intervened (not user dismissal). Nothing started. Handle what changed first, then reassess. If the user clearly says yes to it in chat, start it with `yes`; otherwise propose it again for them to start.",
    resume: false,
  };
}

export const preflight =
  "Before offering a plan, check model availability, branch or worktree state, and active deploys or locks as relevant. Put checks that must wait in step one. Pass `ready: true` when the plan can start.";

export function choiceNote(choice: Exclude<Decision, { readonly kind: "run" }>, editable = false): Note {
  if (choice.kind === "recheck")
    return {
      state: "recheck",
      description: "Double-check workflow",
      text: `The user asked to double-check before running this workflow. Nothing started and this grants no approval. ${preflight} Then pass the full plan as the propose string of a lone workflow call and end the turn for the user to start it.`,
    };
  if (choice.kind === "delay")
    return {
      state: "delayed",
      description: "Delayed workflow",
      text: choice.reason
        ? `The user delayed this workflow proposal. Nothing started. Reason: ${JSON.stringify(choice.reason)}. Leave chat open without repeating immediately or setting a timer. Reassess on a later useful turn before proposing it again for the user to start.`
        : "The user delayed this workflow proposal without a reason. Nothing started. Leave chat open without repeating immediately or setting a timer. Reassess on a later useful turn before proposing it again for the user to start.",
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
    text: `The user requested changes, not execution.${editable ? " Feedback cannot start this plan." : choice.edits.length || choice.context === undefined ? "" : " If their words are a clear yes to the plan as offered, start it with `yes` instead."} Explain any unavailable choice to the user. Apply the requested changes. ${preflight} Pass the full revised plan as the propose string of a lone workflow call and end the turn for the user to start it. Request: ${JSON.stringify(request)}`,
  };
}

export function written(notice: string): string | undefined {
  const context = /"edits":\[\],"context":("(?:[^"\\]|\\.)*")/u.exec(notice)?.[1];
  return context && JSON.parse(context);
}

export function repeated(state: Exclude<Result["state"], "approved" | "superseded">, interrupted: boolean): Note {
  const notes = {
    recheck: () => choiceNote({ kind: "recheck" }),
    delayed: () => choiceNote({ kind: "delay" }),
    dismissed: dismissedNote,
    revise: () => choiceNote({ kind: "revise", edits: [] }),
    blocked: () => blockedNote(""),
    withdrawn: () => withdrawnNote(),
    interrupted: interruptedNote,
  };
  return { ...notes[state](), ...(interrupted && { resume: false }) };
}

function delayed(
  workflow: Pick<Proposal, "id">,
  text: string,
): { readonly kind: "delay"; readonly reason: string } | undefined {
  const parsed = decodeDelay(text);
  if (Option.isNone(parsed)) return;
  const { delay, reason } = parsed.value;
  if (delay !== workflow.id || !reason.isWellFormed() || reason.includes("\0") || !reason.trim()) return;
  return { kind: "delay", reason: reason.trim() };
}

function revision(workflow: Pick<Proposal, "seats">, text: string) {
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
