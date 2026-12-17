import { type DateTime, Predicate, Schema } from "effect";
import { awaiting } from "../publish/server.ts";
import { parked, waitAlarm, waitInput } from "../sessions/park.ts";
import { tag } from "../sessions/tags.ts";
import { parse } from "../workflow/parse.ts";
import { phases, type Lane } from "../workflow/progress.ts";
import { ready, type Flow } from "../workflow/state.ts";

export const marker = { source: "question", state: "check" } as const;

const COLLAB = "collab";
const DECIDER = "verify/decide";

type Part = {
  readonly type: string;
  readonly id?: string;
  readonly text?: string;
  readonly name?: string;
  readonly native?: { readonly metadata?: Readonly<Record<string, unknown>> };
  readonly state?: {
    readonly status: string;
    readonly input?: unknown;
    readonly content?: readonly { readonly type: string; readonly text?: string }[];
    readonly metadata?: Readonly<Record<string, unknown>>;
  };
};

type Message = {
  readonly id: string;
  readonly type: string;
  readonly agent?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: readonly Part[];
};

type Background = {
  readonly kind: string;
  readonly sessionID: string;
  readonly agent?: string;
  readonly childSessionID?: string;
};

export type Turn = {
  readonly sessionID: string;
  readonly session: {
    readonly parentID?: string;
    readonly title?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly time?: { readonly archived?: unknown; readonly busy?: DateTime.Utc | number };
  };
  readonly flow?: Flow;
  readonly standby?: boolean;
  readonly lanes?: Readonly<Record<string, Lane>>;
  readonly messages: readonly Message[];
  readonly background: readonly Background[];
};

export type Verdict =
  | { readonly action: "skip" }
  | {
      readonly action: "nudge";
      readonly messageID: string;
      readonly steps?: readonly number[];
      readonly ready?: readonly number[];
      readonly returned?: readonly number[];
    }
  | { readonly action: "warn"; readonly messageID: string };

const skip: Verdict = { action: "skip" };

const handoff =
  /\bstill open\b[^.?!:]*:|\bwaiting on your?\b|\byour (?:yes|go|call|approval)\b|\brequires (?:separate )?approval\b|\btell me\b|\bsay (?:if|so)\b/iu;
const relay = /^(?:i\s+)?(?:mailed|asked|sent|forwarded|relayed)\b(?!\s+you\b)/iu;

function prose(text: string): string[] {
  let fenced = false;
  const lines = text.split("\n").filter((line) => {
    if (/^\s*(?:`{3,}|~{3,})/u.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced && !/^\s*>/u.test(line) && !/^\s*#{1,6}\s/u.test(line);
  });
  return lines
    .join("\n")
    .replaceAll(/`[^`\n]*`|“[^”]*”|"[^"\n]*"|https?:\/\/\S+/gu, "")
    .split(/\n\s*\n/u)
    .filter((block) => block.trim() !== "" && !/^\s*-{3,}\s*$/u.test(block));
}

export function waiting(text: string): boolean {
  return prose(text)
    .slice(-2)
    .flatMap((block) => block.split(/(?<=[.!?])\s+|\n/u))
    .map((sentence) => sentence.replace(/^\W+/u, ""))
    .filter((sentence) => !relay.test(sentence))
    .some((sentence) => sentence.includes("?") || handoff.test(sentence));
}

function closing(message: Message): string {
  const content = message.content ?? [];
  return content
    .slice(content.findLastIndex((part) => part.type === "tool") + 1)
    .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n\n");
}

function choice(part: Part) {
  if (part.name === "terminal") return part.state?.metadata?.choice;
  if (part.name === "mcp_opencode_terminal") return part.native?.metadata?.choice;
}

const handedOff = (message: Message) => (message.content ?? []).some((part) => choice(part) === "manual");

const parkOffer = Schema.is(
  Schema.Struct({
    tool: Schema.Literal("opencode.session_park"),
    status: Schema.Literal("completed"),
    metadata: Schema.Struct({ handoff: Schema.Literal("park") }),
  }),
);

const offered = (message: Message) =>
  message.type === "assistant" &&
  message.content?.some((part) => {
    if (part.type !== "tool" || part.state?.status !== "completed") return false;
    const metadata = part.state.metadata;
    if (part.name === "done" || part.name === "mcp_opencode_done") return metadata?.handoff === "done";
    return part.name === "execute" && Array.isArray(metadata?.toolCalls) && metadata.toolCalls.some(parkOffer);
  });

const outcome = (message: Message | undefined) =>
  message?.type === "synthetic" && message.metadata?.source === marker.source ? message.metadata.state : undefined;

const published = (message: Message) =>
  message.type === "synthetic" && message.metadata?.source === "publish" && message.metadata.state === "answered"
    ? message.metadata.decisions
    : undefined;

const fromUser = (message: Message) =>
  (message.type === "user" && !message.metadata?.automation) ||
  outcome(message) === "answered" ||
  Array.isArray(published(message)) ||
  (message.type === "synthetic" &&
    message.metadata?.source === "done" &&
    (message.metadata.state === "recheck" ||
      message.metadata.state === "cleanup" ||
      message.metadata.state === "retro"));

const checked = (message: Message | undefined) => outcome(message) === marker.state;

function input({ type, metadata }: Message) {
  if (type !== "synthetic") return type === "user";
  if (metadata?.source !== undefined) return true;
  const instruction = metadata?.instruction;
  return !(Predicate.isObject(instruction) && Array.isArray(instruction.paths));
}

function hold(message: Message) {
  const decisions = published(message);
  if (handedOff(message) || outcome(message) === "dismissed") return true;
  if (Array.isArray(decisions)) return decisions.includes("hold");
  const answers = message.metadata?.answers;
  if (outcome(message) !== "answered") return false;
  return (
    Array.isArray(answers) &&
    answers.some(
      (group) =>
        Array.isArray(group) &&
        group.some(
          (answer) => typeof answer === "string" && /^keep open(?:\s+\(recommended\))?$/iu.test(answer.trim()),
        ),
    )
  );
}

function alarm(period: readonly Message[], session: Turn["session"]) {
  const anchor = session.metadata?.waitInput;
  const inputs = period.filter(input);
  if (!inputs.length) return;
  if (
    waitInput(anchor) &&
    inputs.some((message) => message.id === anchor.id && waitAlarm(message.metadata?.automation))
  )
    return session.metadata?.lapsed ? "deadline" : undefined;
  if (inputs.every((message) => waitAlarm(message.metadata?.automation))) return "stale";
}

function work({ flow, lanes }: Turn, jobs: readonly Background[], wait: boolean) {
  if (flow?.status !== "active") return { unstarted: [], returned: [], decisions: [], running: false };
  const { steps } = parse(flow.source);
  const active = new Set(jobs.map((job) => job.childSessionID));
  const available = ready(flow, steps);
  const state = phases(flow, steps, available, (id) => (active.has(id) ? "running" : lanes?.[id]));
  const open = steps.filter(({ n }) => state[n] === "ready");
  const running = Object.values(state).includes("running");
  const returned = available.filter((n) => state[n] === "returned");
  const blocked =
    open.length === 1 &&
    (open[0].owner.kind === "self" || open[0].owner.kind === "gate") &&
    !running &&
    !returned.length &&
    (wait || jobs.some((job) => job.kind !== "subagent"));
  return {
    unstarted: blocked ? [] : open.filter(({ owner }) => owner.kind !== "you").map(({ n }) => n),
    decisions: open.filter(({ owner }) => owner.kind === "you").map(({ n }) => n),
    returned,
    running,
  };
}

export function exempt(session: Turn["session"]) {
  const park = parked(session.metadata);
  return (
    !!session.parentID ||
    session.time?.archived !== undefined ||
    session.metadata?.closed !== undefined ||
    !!tag(session.title)?.state ||
    (!!park && park.wake.kind !== "wait")
  );
}

function offering({ sessionID, session }: Turn, response: readonly Message[]) {
  for (let i = response.length - 1; i >= 0; i--) {
    const message = response[i];
    if (message.type !== "assistant") return false;
    const tools = message.content?.filter((part) => part.type === "tool");
    if (!tools?.length) continue;
    return (
      message.agent === COLLAB && tools.length === 1 && awaiting(sessionID, session.time?.busy, message.id, tools[0])
    );
  }
  return false;
}

function current(info: Turn) {
  const { messages, session } = info;
  const start = messages.findLastIndex((message) => message.type === "idle");
  const period = messages.slice(start + 1);
  const wake = alarm(period, session);
  if (wake === "stale") return;
  if (!wake && start < 0 && period.some((message) => message.type === "compaction") && !period.some(fromUser)) return;
  const turn = period.slice(Math.max(0, period.findLastIndex(fromUser)));
  const response = turn.slice(turn.findLastIndex(input) + 1);
  const reply = response.findLast((message) => message.type === "assistant");
  if (!reply || reply.agent !== COLLAB || response.some(offered)) return;
  const history = messages.slice(Math.max(0, messages.findLastIndex(fromUser)));
  const held = history.findLastIndex(hold);
  if (held >= 0 && !history.slice(held + 1).some((message) => input(message) && !checked(message))) return;
  return { turn, reply, held: held >= 0 || offering(info, response), deadline: wake === "deadline" };
}

export function review(info: Turn): Verdict {
  const { sessionID, session, background } = info;
  if (exempt(session)) return skip;
  const response = current(info);
  if (!response) return skip;
  const { turn, reply, held, deadline } = response;
  const jobs = background.filter((job) => job.sessionID === sessionID);
  const deciding = jobs.some((job) => job.kind === "subagent" && job.agent === DECIDER);
  const wait = parked(session.metadata)?.wake.kind === "wait";
  const { unstarted, returned, decisions, running } = work(info, jobs, wait);
  const steps = held ? [] : decisions;
  const decision = !held && !deciding && (steps.length || waiting(closing(reply)));
  if (!unstarted.length && !returned.length && !decision) {
    if (jobs.length || running || wait) return skip;
    if (!deadline && (held || info.standby)) return skip;
  }
  if (turn.some(checked)) return { action: "warn", messageID: reply.id };
  return {
    action: "nudge",
    messageID: reply.id,
    ...(steps.length && { steps }),
    ...(unstarted.length && { ready: unstarted }),
    ...(returned.length && { returned }),
  };
}
