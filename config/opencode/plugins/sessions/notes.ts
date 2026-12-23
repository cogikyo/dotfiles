import { Option, Schema } from "effect";
import type { Draft, Input, State } from "./idle.ts";
import { holds } from "./ledger.ts";

type Settled = Pick<Draft, "state" | "detail">;

const choices = new Set(["closed", "research", "archived", "cleanup", "recheck", "retro"]);
const verdicts = new Set(["approved", "hold", "changes"]);
const landings = new Set(["unused", "unknown"]);
const parks: Readonly<Record<string, State>> = {
  declined: "held",
  dismissed: "held",
  confirmed: "answered",
  continued: "answered",
  recheck: "answered",
  change: "answered",
  released: "answered",
};
const reviews: Readonly<Record<string, State>> = {
  dismissed: "held",
  delayed: "held",
  approved: "answered",
  recheck: "answered",
  revise: "answered",
  blocked: "answered",
  withdrawn: "withdrawn",
  interrupted: "withdrawn",
};
const list = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const array = (text: string | null) => (text === null ? [] : Option.getOrElse(list(text), () => []));
const Answers = Schema.NonEmptyArray(Schema.NonEmptyArray(Schema.String));
const answers = Schema.is(Answers);

export function decided(value: unknown): Settled {
  if (!answers(value)) return { state: "ambiguous", detail: "unreadable answer" };
  return value.some((group) => group.some((answer) => holds.test(answer.trim())))
    ? { state: "held", detail: "keep" }
    : { state: "answered" };
}

function published(note: Input): Settled {
  if (note.state === "rejected") return { state: "answered", detail: "incomplete" };
  if (note.state === "withdrawn") return { state: "withdrawn", detail: "gone" };
  const decisions = array(note.decisions);
  if (note.state !== "answered" || !decisions.length || decisions.some((value) => !verdicts.has(String(value))))
    return { state: "unknown", detail: "unrecognized" };
  if (decisions.includes("hold")) return { state: "held", detail: "hold" };
  return { state: "answered", detail: decisions.includes("changes") ? "changes" : "approved" };
}

const recognized = (states: Readonly<Record<string, State>>, state: string | null): Settled =>
  state !== null && Object.hasOwn(states, state)
    ? { state: states[state], detail: state }
    : { state: "unknown", detail: "unrecognized" };

export const settlers: Record<"question" | "done" | "publish" | "workflow", (note: Input) => Settled> = {
  done: ({ state }) => {
    if (state !== null && choices.has(state)) return { state: "answered", detail: state };
    return state === "withdrawn" ? { state: "withheld" } : { state: "unknown", detail: "unrecognized" };
  },
  publish: published,
  workflow: ({ state }) => recognized(reviews, state),
  question: (note) => {
    if (note.by !== null && note.by !== "user") return { state: "other", detail: "non-user" };
    if (note.state === "answered")
      return decided(note.answers === null ? undefined : Option.getOrUndefined(list(note.answers)));
    if (note.state === "dismissed") return { state: "held", detail: "dismissed" };
    if (note.state === "withdrawn") return { state: "withdrawn", detail: "mail" };
    if (note.state === "failed") return { state: "ambiguous", detail: "dropped" };
    return { state: "unknown", detail: "unrecognized" };
  },
};

export const landing = (note: Input, matched: readonly Input[]) =>
  note.source === "publish" &&
  note.state !== null &&
  landings.has(note.state) &&
  matched.some((prior) => prior.seq < note.seq && prior.state === "answered");

export function noted(note: Input): Draft | undefined {
  const base = { ref: note.id, seq: note.seq, at: note.seq, note: note.seq };
  if (note.source === "park") return { ...base, tool: "park", ...recognized(parks, note.state) };
}
