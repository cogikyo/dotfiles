import { parked } from "../sessions/park.ts";
import { tag } from "../sessions/tags.ts";
import { parse, type Step } from "../workflow/parse.ts";
import { ready, type Flow } from "../workflow/state.ts";

export const marker = { source: "question", state: "check" } as const;

const COLLAB = "collab";
const DECIDER = "verify/decide";

type Part = {
  readonly type: string;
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

type Background = { readonly kind: string; readonly sessionID: string; readonly agent?: string };

export type Turn = {
  readonly sessionID: string;
  readonly session: {
    readonly parentID?: string;
    readonly title?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly time?: { readonly archived?: unknown };
  };
  readonly flow?: Flow;
  readonly messages: readonly Message[];
  readonly background: readonly Background[];
};

export type Verdict =
  | { readonly action: "skip" }
  | { readonly action: "nudge"; readonly messageID: string; readonly steps?: readonly number[] }
  | { readonly action: "warn"; readonly messageID: string };

const skip: Verdict = { action: "skip" };

const handoff = /\bstill open\b[^.?!:]*:|\bwaiting on your?\b|\byour (?:yes|go|call)\b|\btell me\b|\bsay (?:if|so)\b/iu;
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

const outcome = (message: Message | undefined) =>
  message?.type === "synthetic" && message.metadata?.source === marker.source ? message.metadata.state : undefined;

const fromUser = (message: Message) =>
  (message.type === "user" && !message.metadata?.automation) || outcome(message) === "answered";

const includes = (list: unknown, n: number) => Array.isArray(list) && list.includes(n);

function released(part: Part, step: Step, diff: Flow["diff"]) {
  if (part.name !== "workflow" && part.name !== "mcp_opencode_workflow") return false;
  if (part.state?.status !== "completed") return false;
  const { input } = part.state;
  if (typeof input !== "object" || input === null) return false;
  if ("start" in input && (!diff || diff.added.includes(step.n) || diff.changed.some(({ n }) => n === step.n)))
    return true;
  if ("repair" in input && includes(input.repair, step.n)) return true;
  return step.after.some(
    (n) => ("done" in input && includes(input.done, n)) || ("skip" in input && includes(input.skip, n)),
  );
}

function outstanding(flow: Flow | undefined, turn: readonly Message[]) {
  if (flow?.status !== "active") return [];
  const { steps } = parse(flow.source);
  const open = new Set(ready(flow, steps));
  const decisions = steps.filter((step) => step.owner.kind === "you" && open.has(step.n));
  if (!decisions.length) return [];
  const hold = turn.findLastIndex((message) => handedOff(message) || outcome(message) === "dismissed");
  if (hold < 0 && fromUser(turn[0])) return decisions.map(({ n }) => n);
  const work = turn.slice(hold + 1).flatMap((message) => message.content ?? []);
  return decisions.filter((step) => work.some((part) => released(part, step, flow.diff))).map(({ n }) => n);
}

const checked = (message: Message | undefined) => outcome(message) === marker.state;

export function exempt(session: Turn["session"]) {
  const state = tag(session.title)?.state;
  return (
    !!session.parentID ||
    session.time?.archived !== undefined ||
    !!parked(session.metadata) ||
    state === "closed" ||
    state === "archived"
  );
}

export function review({ sessionID, session, messages, background, flow }: Turn): Verdict {
  if (exempt(session)) return skip;
  if (background.some((job) => job.kind === "subagent" && job.sessionID === sessionID && job.agent === DECIDER))
    return skip;

  const start = messages.findLastIndex((message) => message.type === "idle");
  if (start < 0 && messages.some((message) => message.type === "compaction")) return skip;
  const period = messages.slice(start + 1);
  const turn = period.slice(Math.max(0, period.findLastIndex(fromUser)));
  const input = turn.findLastIndex((message) => message.type === "user" || message.type === "synthetic");
  const response = turn.slice(input + 1);
  const reply = response.findLast((message) => message.type === "assistant");
  if (!reply || reply.agent !== COLLAB) return skip;
  if (outcome(turn[input]) === "dismissed" || response.some(handedOff)) return skip;
  const steps = outstanding(flow, turn);
  if (!steps.length && !waiting(closing(reply))) return skip;
  if (!turn.some(checked)) return { action: "nudge", messageID: reply.id, ...(steps.length && { steps }) };
  return checked(turn[input]) ? { action: "warn", messageID: reply.id } : skip;
}
