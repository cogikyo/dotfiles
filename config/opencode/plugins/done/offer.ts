import { Form } from "@opencode/schema/form";
import { Schema } from "effect";
import { states } from "../sessions/tags.ts";
import { type Edit, measure } from "./edits.ts";

const choices = ["closed", "research", "cleanup", "recheck", "retro", "keep", "archived"] as const;
const Choice = Schema.Literals(choices);
export type Choice = typeof Choice.Type;
export const closes = Schema.is(Schema.Literals([...states, "retro"]));

const Reason = Schema.Struct({
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u)).annotate({
    description: "The original commit's hash from Done's refusal, at least 7 characters.",
  }),
  why: Schema.String.check(
    Schema.makeFilter(
      (text) =>
        (!!text.trim() && !/\p{Cc}/u.test(text) && Buffer.byteLength(text) <= 200) ||
        "Give one nonblank line of at most 200 bytes.",
    ),
  ).annotate({
    description: "One short plain line saying why the landed version differs. Cullyn reads it on the form.",
  }),
});

export const Input = Schema.Struct({
  recommend: Schema.Literals(choices.filter((value) => value !== "retro")),
  flags: Schema.Array(Schema.Literals(["fix", "issues", "reviewme", "todo"])).check(Schema.isUnique()),
  summary: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (text) => (!text.includes("\0") && Buffer.byteLength(text) <= 4000) || "Use 1–4000 bytes without NUL.",
    ),
  ),
  edits: Schema.optionalKey(
    Schema.Array(Reason).check(Schema.isMinLength(1)).annotate({
      description:
        "Omit unless Done refused because commits changed while landing. Then compare each named commit with its landed version and give one reason per commit, for exactly the commits Done named. Repeat them on later calls. This cannot excuse work that has not landed.",
    }),
  ),
});
export type Input = typeof Input.Type;

export function describe({ summary, edits: reasons = [] }: Input, edits: readonly Edit[]) {
  if (!edits.length) return summary;
  const lines = edits.map((edit) => {
    const why = reasons.find(({ commit }) => edit.from.startsWith(commit))?.why;
    return `- ${edit.from.slice(0, 8)} → ${edit.to.slice(0, 8)}: ${measure(edit)}. ${why}`;
  });
  return [summary, "", "Changed while landing:", ...lines].join("\n");
}

export function form(
  { sessionID, messageID, id }: { sessionID: string; messageID: string; id: string },
  input: Input,
  edits: readonly Edit[],
  {
    formID = Form.ID.create(),
    keep = "Continue working",
  }: { formID?: Form.ID; keep?: "Not done" | "Continue working" } = {},
): Form.Info {
  const { recommend } = input;
  const title = "Finished";
  const labels = {
    closed: "Done",
    research: "Research",
    cleanup: "Cleanup",
    recheck: "Double-check",
    retro: "Retro",
    keep,
    archived: "Archive",
  } satisfies Record<Choice, string>;
  const options = choices.map((value) => ({
    value,
    label: labels[value] + (value === recommend ? " (Recommended)" : ""),
  }));
  return {
    sessionID,
    id: formID,
    title,
    metadata: { kind: "done", tool: { messageID, id } },
    fields: [
      {
        key: "q0",
        type: "string",
        title,
        description: describe(input, edits),
        custom: false,
        default: recommend,
        options,
      },
    ],
  };
}

export function choice(answer?: Form.Answer): Choice {
  if (!answer || Object.keys(answer).length !== 1) return "keep";
  return Schema.is(Choice)(answer.q0) ? answer.q0 : "keep";
}
