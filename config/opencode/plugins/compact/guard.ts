import type { Plugin } from "@opencode/plugin";
import { tag } from "../sessions/tags.ts";
import { fact } from "../workflow/progress.ts";
import { ladder, type Ref } from "./limits.ts";
import { label } from "./nudge.ts";

export type ChildInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

export type TurnMessage = {
  readonly type: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: readonly {
    readonly type: string;
    readonly id?: string;
    readonly name?: string;
    readonly state?: {
      readonly status: string;
      readonly input?: unknown;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };
  }[];
};

export function runningChildren(children: readonly ChildInfo[]) {
  return children.filter((child) => child.metadata?.closed === undefined && fact(child)?.lane === "running");
}

function describeChild(child: ChildInfo) {
  const lane = typeof child.metadata?.lane === "string" ? child.metadata.lane : undefined;
  if (lane) return `${lane} (${child.agent ?? "child"}, ${child.id})`;
  return `${child.agent ?? "child"} (${child.id})`;
}

function latestTurn(messages: readonly TurnMessage[]) {
  const end = messages.at(-1)?.type === "idle" ? messages.length - 1 : messages.length;
  const start = messages.slice(0, end).findLastIndex((message) => message.type === "idle");
  return messages.slice(start + 1, end);
}

export function askedQuestion(messages: readonly TurnMessage[]) {
  const turn = latestTurn(messages);
  const settled = new Set<string>();
  for (const message of turn) {
    if (message.type !== "synthetic") continue;
    if (message.metadata?.source === "question" && typeof message.metadata.callID === "string")
      settled.add(message.metadata.callID);
  }
  return turn.some(
    (message) =>
      message.type === "assistant" &&
      (message.content ?? []).some(
        (part) =>
          part.type === "tool" &&
          part.name === "question" &&
          part.state?.status !== "error" &&
          (part.id === undefined || !settled.has(part.id)),
      ),
  );
}

function isProposeInput(input: unknown) {
  return (
    typeof input === "object" &&
    input !== null &&
    "propose" in input &&
    typeof input.propose === "string" &&
    input.propose.trim() !== ""
  );
}

export function proposedWorkflow(messages: readonly TurnMessage[]) {
  const turn = latestTurn(messages);
  const settled = new Set<string>();
  for (const message of turn) {
    if (message.type !== "synthetic") continue;
    if (message.metadata?.source === "workflow" && typeof message.metadata.callID === "string")
      settled.add(message.metadata.callID);
  }
  return turn.some(
    (message) =>
      message.type === "assistant" &&
      (message.content ?? []).some(
        (part) =>
          part.type === "tool" &&
          part.name === "workflow" &&
          part.state?.status !== "error" &&
          (part.state?.metadata?.handoff === "workflow" || isProposeInput(part.state?.input)) &&
          (part.id === undefined || !settled.has(part.id)),
      ),
  );
}

export function checkCompact(facts: {
  readonly root: boolean;
  readonly requested?: boolean;
  readonly title?: string;
  readonly tokens: number;
  readonly model?: Ref;
  readonly focus?: boolean;
  readonly children: readonly ChildInfo[];
  readonly messages: readonly TurnMessage[];
  readonly openQuestions?: number;
}): string | undefined {
  if (!facts.root || facts.requested) return undefined;
  const state = tag(facts.title)?.state;
  if (state !== undefined)
    return `compact: refused because this session is tagged ${state}. Closed, archived, and research sessions use \`done\` rather than unrequested compaction (pass \`requested: true\` only if the user explicitly asked).`;
  const bounds = ladder(facts.model, facts.focus);
  if (facts.tokens < bounds.floor)
    return `compact: refused at ${label(facts.tokens)} tokens; unrequested compaction ${facts.focus ? "in Focus" : "on this model"} starts at ${label(bounds.floor)}. Do not compact early unless the user explicitly asked (pass \`requested: true\` only if they did).`;
  return checkWork(facts.children, facts.messages, facts.openQuestions);
}

function checkWork(children: readonly ChildInfo[], messages: readonly TurnMessage[], openQuestions = 0) {
  const active = runningChildren(children);
  if (active.length)
    return `compact: refused while running children are in flight (${active.map(describeChild).join(", ")}). Wait for them to finish before compacting.`;
  if (askedQuestion(messages))
    return "compact: refused because a `question` form is queued for the user on this turn. Finish the turn so the user can answer before compacting.";
  if (proposedWorkflow(messages))
    return "compact: refused because a `workflow` review is pending for the user. Finish the turn so the user can review before compacting.";
  if (openQuestions > 0)
    return "compact: refused while open questions are waiting. Resolve or wait for answers before compacting.";
  return undefined;
}

export function checkStandby(facts: {
  readonly session: ChildInfo;
  readonly children: readonly ChildInfo[];
  readonly messages: Awaited<ReturnType<Plugin.Context["session"]["context"]>>;
  readonly messageID: string;
  readonly openQuestions?: number;
}) {
  const { session, children, messages, messageID, openQuestions = 0 } = facts;
  if (session.metadata?.park || session.revert) return "Standby cannot replace a park or commit a staged undo.";
  const work = checkWork(children, messages, openQuestions);
  if (work) return work;
  const call = messages.findLastIndex((message) => message.id === messageID);
  if (call < 0) return "Standby no longer belongs to this turn.";
  for (const message of messages.slice(call)) {
    if (message.type !== "assistant") return "New input superseded standby.";
    if (message.content.some((part) => part.type === "tool" && (message.id !== messageID || part.name !== "compact")))
      return "Call standby alone as the last tool of the turn.";
  }
  return undefined;
}

export type ConcludeMode = "compact" | "workflow";

export function shouldConclude(facts: {
  readonly root: boolean;
  readonly compacting: boolean;
  readonly title?: string;
  readonly tokens: number;
  readonly model?: Ref;
  readonly mode?: ConcludeMode;
  readonly focus?: boolean;
  readonly children: readonly ChildInfo[];
  readonly messages: readonly TurnMessage[];
  readonly openQuestions?: number;
}): boolean {
  if (facts.compacting || !facts.root) return false;
  if (tag(facts.title)?.state !== undefined) return false;
  const bounds = ladder(facts.model, facts.focus);
  const min = facts.mode === "compact" ? bounds.floor : bounds.target;
  if (facts.tokens < min) return false;
  return !checkWork(facts.children, facts.messages, facts.openQuestions);
}
