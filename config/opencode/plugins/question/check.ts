import { type DateTime, Predicate, Schema } from "effect";
import { requests } from "../mail/letter.ts";
import { read } from "../mail/mail.ts";
import { awaiting as publishing } from "../publish/server.ts";
import { parkAlarm, parked, waitInput } from "../sessions/park.ts";
import { tag } from "../sessions/tags.ts";
import { awaiting as proposing } from "../workflow/consent.ts";
import { parse } from "../workflow/parse.ts";
import { phases, type Lane } from "../workflow/progress.ts";
import { ready, versions, type Flow } from "../workflow/state.ts";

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

export type LedgerFlow = {
  readonly rev: number;
  readonly rounds?: number;
  readonly steps: readonly number[];
  readonly asks?: readonly string[];
};

export type LedgerQuestion = {
  readonly id: string;
  readonly wait: boolean;
  readonly approval: boolean;
  readonly check?: "ready" | "verdict";
  readonly flow?: LedgerFlow;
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
  readonly hold?: boolean;
  readonly standby?: boolean;
  readonly lanes?: Readonly<Record<string, Lane>>;
  readonly ledger?: readonly LedgerQuestion[];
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
const approvalAsk = /\bapprov(?:al|e|ed|ing)\b/iu;
const newApproval = /\b(?:requires\s+(?:separate\s+)?approval|separate\s+approval)\b/iu;
const qid = /\bqst_[A-Za-z0-9]{8,60}\b/gu;
const relay = /^(?:i\s+)?(?:mailed|asked|sent|forwarded|relayed)\b(?!\s+you\b)/iu;

function prose(text: string, keep?: ReadonlySet<string>): string[] {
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
    .replaceAll(/`([^`\n]*)`|“[^”]*”|"[^"\n]*"|https?:\/\/\S+/gu, (_, code: string | undefined) =>
      code && keep?.has(code.trim()) ? code.trim() : "",
    )
    .split(/\n\s*\n/u)
    .filter((block) => block.trim() !== "" && !/^\s*-{3,}\s*$/u.test(block));
}

function sentences(text: string, keep?: ReadonlySet<string>): string[] {
  return prose(text, keep)
    .slice(-2)
    .flatMap((block) => block.split(/(?<=[.!?])\s+|\n/u))
    .map((sentence) => sentence.replace(/^\W+/u, ""))
    .filter((sentence) => !relay.test(sentence));
}

const cites = (sentence: string, ids: ReadonlySet<string>) =>
  [...sentence.matchAll(qid)].some(([found]) => ids.has(found));

export function waiting(text: string, optional?: ReadonlySet<string>): boolean {
  return sentences(text, optional).some(
    (sentence) =>
      (sentence.includes("?") || handoff.test(sentence)) &&
      (!optional?.size || !cites(sentence, optional) || approvalAsk.test(sentence)),
  );
}

function approving(text: string, hasOpenApproval: boolean): boolean {
  return sentences(text).some((sentence) => {
    if (!approvalAsk.test(sentence)) return false;
    if (!hasOpenApproval) return sentence.includes("?") || handoff.test(sentence);
    return sentence.includes("?") || newApproval.test(sentence);
  });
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

const compacting = ({ type, content }: Message) =>
  type === "assistant" &&
  content?.some(
    ({ name, state }) =>
      (name === "compact" || name === "mcp_opencode_compact") &&
      state?.status === "completed" &&
      !(Predicate.isObject(state.input) && state.input.standby),
  );

const outcome = (message: Message | undefined) =>
  message?.type === "synthetic" && message.metadata?.source === marker.source ? message.metadata.state : undefined;

const published = (message: Message) =>
  message.type === "synthetic" && message.metadata?.source === "publish" && message.metadata.state === "answered"
    ? message.metadata.decisions
    : undefined;

const workflowReply = ({ type, metadata }: Message) =>
  type === "synthetic" &&
  metadata?.source === "workflow" &&
  (metadata.state === "approved" ||
    metadata.state === "revise" ||
    metadata.state === "recheck" ||
    metadata.state === "blocked");

const workflowHold = ({ type, metadata }: Message) =>
  type === "synthetic" &&
  metadata?.source === "workflow" &&
  (metadata.state === "dismissed" || metadata.state === "delayed");

const fromUser = (message: Message) =>
  (message.type === "user" && !message.metadata?.automation) ||
  (outcome(message) === "answered" && (message.metadata?.by === undefined || message.metadata.by === "user")) ||
  Array.isArray(published(message)) ||
  workflowReply(message) ||
  (message.type === "synthetic" &&
    message.metadata?.source === "done" &&
    (message.metadata.state === "recheck" ||
      message.metadata.state === "cleanup" ||
      message.metadata.state === "retro"));

const checked = (message: Message | undefined) => outcome(message) === marker.state;

function reminder({ type, id, metadata }: Message) {
  if (type !== "synthetic") return false;
  if (metadata?.source === marker.source) return metadata.state === "restated";
  if (metadata?.source === "mail-repeat") return !!metadata.automation;
  if (metadata?.source !== "mail") return false;
  if (metadata.automation) return true;
  if (metadata.kind !== "info" || metadata.urgent || metadata.replyTo) return false;
  const mail = read(metadata);
  return metadata.id !== id || (!!mail && !requests(mail));
}

function input(message: Message) {
  const { type, metadata } = message;
  if (type !== "synthetic") return type === "user";
  if (reminder(message)) return false;
  if (metadata?.source !== undefined) return true;
  const instruction = metadata?.instruction;
  return !(Predicate.isObject(instruction) && Array.isArray(instruction.paths));
}

function hold(message: Message) {
  const decisions = published(message);
  if (handedOff(message) || outcome(message) === "dismissed" || workflowHold(message)) return true;
  if (Array.isArray(decisions)) return decisions.includes("hold");
  if (outcome(message) === "closed" && message.metadata?.by === "user") return true;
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
    inputs.some((message) => message.id === anchor.id && parkAlarm(message.metadata?.automation))
  )
    return session.metadata?.lapsed ? "deadline" : undefined;
  if (inputs.every((message) => parkAlarm(message.metadata?.automation))) return "stale";
}

function work({ flow, lanes, hold }: Turn, jobs: readonly Background[], wait: boolean) {
  if (!flow) return { unstarted: [], returned: [], decisions: [], running: false };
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
    unstarted: blocked || hold ? [] : open.filter(({ owner }) => owner.kind !== "you").map(({ n }) => n),
    decisions: hold ? [] : open.filter(({ owner }) => owner.kind === "you").map(({ n }) => n),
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

function workflowOffer({ sessionID, session, messages, flow }: Turn, reply: Message) {
  const pending = proposing(sessionID, session.time?.busy, messages, flow);
  return pending === "proposal" || (pending === "mail" && !waiting(closing(reply)));
}

function publishOffer({ sessionID, session }: Turn, response: readonly Message[]) {
  for (let i = response.length - 1; i >= 0; i--) {
    const message = response[i];
    if (message.type !== "assistant") return false;
    const tools = message.content?.filter((part) => part.type === "tool");
    if (!tools?.length) continue;
    if (message.agent !== COLLAB || tools.length !== 1) return false;
    return publishing(sessionID, session.time?.busy, message.id, tools[0]);
  }
  return false;
}

function repairCount(flow: Flow) {
  return Object.values(flow.rounds).reduce((sum, count) => sum + count, 0);
}

function stamps(steps: Parameters<typeof versions>[0]) {
  return new Map([...versions(steps)].map(([n, version]) => [n, Bun.hash(JSON.stringify(version)).toString(36)]));
}

export function flowSnapshot(flow: Flow | null | undefined) {
  if (flow === undefined) return undefined;
  if (!flow) return { rev: 0, rounds: 0, steps: [] as number[] };
  const { steps } = parse(flow.source);
  const available = new Set(ready(flow, steps));
  const asked = steps.filter(({ n, owner }) => owner.kind === "you" && available.has(n)).map(({ n }) => n);
  const now = stamps(steps);
  return { rev: flow.rev, rounds: repairCount(flow), steps: asked, asks: asked.map((n) => now.get(n)!) };
}

function matchAll(candidates: readonly number[], edges: ReadonlyMap<number, readonly number[]>): boolean {
  const owner = new Map<number, number>();
  const augment = (step: number, seen: Set<number>): boolean => {
    for (const idx of edges.get(step) ?? []) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      const prev = owner.get(idx);
      if (prev === undefined || augment(prev, seen)) {
        owner.set(idx, step);
        return true;
      }
    }
    return false;
  };
  return candidates.every((step) => augment(step, new Set()));
}

function uncoveredDecisions(
  flow: Flow | undefined,
  decisions: readonly number[],
  approvals: readonly LedgerQuestion[],
): readonly number[] {
  if (!decisions.length || !approvals.length) return decisions;
  const rev = flow?.rev ?? 0;
  const rounds = flow ? repairCount(flow) : 0;
  const now = stamps(flow ? parse(flow.source).steps : []);
  const eligible = ({ flow: asked }: LedgerQuestion, n: number) =>
    !asked ||
    ((asked.rounds ?? 0) === rounds &&
      (asked.asks ? asked.asks.includes(now.get(n) ?? "") : asked.rev === rev && asked.steps.includes(n)));
  const uncovered: number[] = [];
  const candidates: number[] = [];
  const edges = new Map<number, number[]>();
  for (const n of decisions) {
    const fits = approvals.flatMap((question, idx) => (eligible(question, n) ? [idx] : []));
    if (fits.length) {
      candidates.push(n);
      edges.set(n, fits);
    } else uncovered.push(n);
  }
  if (!candidates.length || matchAll(candidates, edges)) return uncovered;
  return [...uncovered, ...candidates].toSorted((a, b) => a - b);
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
  if (workflowOffer(info, reply) || publishOffer(info, response)) return;
  return {
    turn,
    reply,
    held: held >= 0,
    deadline: wake === "deadline",
    compacts: response.some(compacting),
  };
}

export function review(info: Turn): Verdict {
  const { sessionID, session, background } = info;
  if (exempt(session)) return skip;
  const found = current(info);
  if (!found) return skip;
  const { turn, reply, held, deadline, compacts } = found;
  const jobs = background.filter((job) => job.sessionID === sessionID);
  const deciding = jobs.some((job) => job.kind === "subagent" && job.agent === DECIDER);
  const open = info.ledger ?? [];
  const required = open.filter((question) => question.wait);
  const approvals = required.filter((question) => question.approval);
  const optionalIDs = new Set(open.filter((question) => !question.wait).map((question) => question.id));
  const parkWait = parked(session.metadata)?.wake.kind === "wait";
  const questionWait = required.length > 0;
  const wait = parkWait || questionWait;
  const { unstarted, returned, decisions, running } = work(info, jobs, wait);
  const steps = held ? [] : uncoveredDecisions(info.flow, decisions, approvals);
  const text = closing(reply);
  const ask = questionWait
    ? approving(text, approvals.length > 0)
    : waiting(text, jobs.length || running ? optionalIDs : undefined);
  const decision = !held && !deciding && (steps.length > 0 || ask);
  if (compacts && !decision) return skip;
  if (!unstarted.length && !returned.length && !decision) {
    if (jobs.length || running || wait) return skip;
    if (!deadline && (held || info.standby || (!turn.some(input) && turn.some(reminder)))) return skip;
  }
  if (turn.some(checked)) return { action: "warn", messageID: reply.id };
  return {
    action: "nudge",
    messageID: reply.id,
    ...(steps.length && { steps }),
    ...(!compacts && unstarted.length && { ready: unstarted }),
    ...(!compacts && returned.length && { returned }),
  };
}

export function stalled(messages: readonly Message[]) {
  return messages.slice(messages.findLastIndex(input) + 1).some(compacting);
}
