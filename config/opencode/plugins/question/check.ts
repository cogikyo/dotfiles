import { tag } from "../sessions/tags.ts";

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
    readonly time?: { readonly archived?: unknown };
  };
  readonly messages: readonly Message[];
  readonly background: readonly Background[];
};

export type Verdict = { readonly action: "skip" } | { readonly action: "nudge" | "warn"; readonly messageID: string };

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

const checked = (message: Message | undefined) =>
  message?.type === "synthetic" &&
  message.metadata?.source === marker.source &&
  message.metadata.state === marker.state;

function exempt(session: Turn["session"]) {
  const state = tag(session.title)?.state;
  return !!session.parentID || session.time?.archived !== undefined || state === "closed" || state === "archived";
}

export function review({ sessionID, session, messages, background }: Turn): Verdict {
  if (exempt(session)) return skip;
  if (background.some((job) => job.kind === "subagent" && job.sessionID === sessionID && job.agent === DECIDER))
    return skip;

  const start = messages.findLastIndex((message) => message.type === "idle");
  if (start < 0 && messages.some((message) => message.type === "compaction")) return skip;
  const period = messages.slice(start + 1);
  const input = period.findLastIndex((message) => message.type === "user" || message.type === "synthetic");
  const response = period.slice(input + 1);
  const reply = response.findLast((message) => message.type === "assistant");
  if (!reply || reply.agent !== COLLAB) return skip;
  if (response.some(handedOff)) return skip;
  if (!waiting(closing(reply))) return skip;
  if (!period.some(checked)) return { action: "nudge", messageID: reply.id };
  return checked(period[input]) ? { action: "warn", messageID: reply.id } : skip;
}
