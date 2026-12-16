import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";
import type { State } from "../sessions/tags.ts";

const choices = ["closed", "research", "archived", "recheck", "keep"] as const;
const Choice = Schema.Literals(choices);
export type Choice = typeof Choice.Type;

const labels = {
  closed: "Done",
  research: "Research",
  archived: "Archive",
  recheck: "Double-check",
  keep: "Not done",
} satisfies Record<State | "recheck" | "keep", string>;

export const Input = Schema.Struct({
  recommend: Choice,
  flags: Schema.Array(Schema.Literals(["fix", "issues", "reviewme", "todo"])).check(Schema.isUnique()),
  summary: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (text) => (!text.includes("\0") && Buffer.byteLength(text) <= 4000) || "Use 1–4000 bytes without NUL.",
    ),
  ),
});
export type Input = typeof Input.Type;

export function form({ sessionID, messageID, id }: Tool.Context, { recommend, summary }: Input): Form.Info {
  const title = "Finished";
  const options = choices.map((value) => ({
    value,
    label: labels[value] + (value === recommend ? " (Recommended)" : ""),
  }));
  return {
    sessionID,
    id: Form.ID.create(),
    title,
    metadata: { kind: "done", tool: { messageID, id } },
    fields: [{ key: "q0", type: "string", title, description: summary, custom: false, default: recommend, options }],
  };
}

export function choice(answer?: Form.Answer): Choice {
  if (!answer || Object.keys(answer).length !== 1) return "keep";
  return Schema.is(Choice)(answer.q0) ? answer.q0 : "keep";
}
