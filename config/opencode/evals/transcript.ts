import type { Log } from "./play.ts";
import type { Entry, Step, Tokens, ToolEntry, Transcript } from "./types.ts";
import { resume, words } from "./wire.ts";

const zero: Tokens = { input: 0, output: 0, reasoning: 0, read: 0, write: 0 };

const spent = (tokens: any): Tokens =>
  tokens ? { ...zero, ...tokens, read: tokens.cache.read, write: tokens.cache.write, cache: undefined } : zero;

function called(part: any, step: number, log: Log): ToolEntry {
  const { id, name, state, time } = part;
  const settled = state.status === "completed" || state.status === "error";
  return {
    type: "tool",
    step,
    id,
    tool: name,
    input: state.input,
    status: settled ? state.status : "unfinished",
    result: state.status === "error" ? state.error.message : words(state.content),
    by: log.find(({ call }) => call.id === id)?.by ?? "real",
    at: time.created,
    ...(time.completed && { ms: time.completed - (time.ran ?? time.created) }),
  };
}

/** Code Mode omits the parent call ID, so timing only suggests a match. */
function nested(message: any, step: number, log: Log): ToolEntry[] {
  const programs = message.content.filter((part: any) => part.type === "tool" && part.name === "execute");
  return log
    .filter(({ call }) => call.codemode && call.messageID === message.id)
    .map(({ call, by, result, failed, at, ms }) => ({
      type: "tool",
      step,
      id: call.id,
      parent: programs.findLast((part: any) => (part.time.ran ?? part.time.created) <= at)?.id ?? programs[0]?.id,
      tool: call.tool,
      input: call.input,
      status: failed ? "error" : result === undefined ? "unfinished" : "completed",
      result: result ?? "",
      by,
      at,
      ms,
    }));
}

function replied(message: any, step: number, log: Log): Entry[] {
  const inner = nested(message, step, log);
  return message.content.flatMap((part: any): Entry[] => {
    if (part.type !== "tool")
      return [{ type: part.type, step, text: part.text, at: part.time?.created ?? message.time.created }];
    return [called(part, step, log), ...inner.filter(({ parent }) => parent === part.id)];
  });
}

export function build(messages: any[], log: Log): Pick<Transcript, "steps" | "tokens" | "errors" | "entries"> {
  const steps: Step[] = [];
  const entries: Entry[] = [];
  for (const message of messages) {
    const at = message.time.created;
    if (message.type === "assistant") {
      const { finish, error, tokens, time } = message;
      steps.push({
        at,
        ms: time.completed && time.completed - at,
        finish,
        tokens: spent(tokens),
        error: error?.message,
      });
      entries.push(...replied(message, steps.length, log));
    } else if (typeof message.text === "string" && !(resume in (message.metadata ?? {})))
      entries.push({ type: message.type === "user" ? "user" : "note", step: steps.length, text: message.text, at });
  }
  const tokens = steps.reduce<Tokens>((sum, step) => {
    const keys = Object.keys(zero) as (keyof Tokens)[];
    return Object.fromEntries(keys.map((key) => [key, sum[key] + step.tokens[key]])) as Tokens;
  }, zero);
  return { steps, tokens, entries, errors: steps.flatMap(({ error }) => error ?? []) };
}
