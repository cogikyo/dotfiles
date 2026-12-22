import { Form } from "@opencode/schema/form";
import { Schema } from "effect";
import { states } from "../sessions/tags.ts";

const choices = ["closed", "research", "cleanup", "recheck", "retro", "keep", "archived"] as const;
const Choice = Schema.Literals(choices);
export type Choice = typeof Choice.Type;
export const closes = Schema.is(Schema.Literals([...states, "retro"]));

export const Input = Schema.Struct({
  recommend: Schema.Literals(choices.filter((value) => value !== "retro")),
  flags: Schema.Array(Schema.Literals(["fix", "issues", "reviewme", "todo"])).check(Schema.isUnique()),
  summary: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (text) => (!text.includes("\0") && Buffer.byteLength(text) <= 4000) || "Use 1–4000 bytes without NUL.",
    ),
  ),
});
export type Input = typeof Input.Type;

export function form(
  { sessionID, messageID, id }: { sessionID: string; messageID: string; id: string },
  { recommend, summary }: Input,
  formID = Form.ID.create(),
): Form.Info {
  const title = "Finished";
  const labels = {
    closed: "Done",
    research: "Research",
    cleanup: "Cleanup",
    recheck: "Double-check",
    retro: "Retro",
    keep: "Continue working",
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
        description: summary,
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
