import { Form } from "@opencode/schema/form";
import { Schema } from "effect";
import { states } from "../sessions/tags.ts";

const choices = ["closed", "research", "cleanup", "recheck", "retro", "keep", "archived"] as const;
const Choice = Schema.Literals(choices);
export type Choice = typeof Choice.Type;
export const closes = Schema.is(Schema.Literals([...states, "retro"]));

const maxSummary = 700;
const maxParagraph = 260;
const cleanupPreview = /^Cleanup: archive and remove /u;
const bulletLine = /^\s*(?:[-*]|\d+\.)\s/u;

function stripLinks(text: string) {
  return text
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, "")
    .replace(/\[([^\]\n]*)\]\(https?:\/\/[^)\n]*\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, "");
}

function longestProseRun(blocks: readonly string[]) {
  let longest = 0;
  for (const block of blocks) {
    let run: string[] = [];
    const flush = () => {
      if (!run.length) return;
      longest = Math.max(longest, Array.from(stripLinks(run.join("\n")).trim()).length);
      run = [];
    };
    for (const line of block.split("\n")) {
      if (bulletLine.test(line)) flush();
      else run.push(line);
    }
    flush();
  }
  return longest;
}

export function summaryProblem(text: string) {
  const nonPreview = text
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => (cleanupPreview.test(line) ? "" : line))
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n");
  const size = Array.from(
    stripLinks(nonPreview)
      .replace(/\n{3,}/gu, "\n\n")
      .trim(),
  ).length;
  const rawBlocks = nonPreview.split(/\n[ \t]*\n+/u).filter((block) => block.trim() !== "");
  const blocks = rawBlocks
    .map((raw) => ({
      text: stripLinks(raw).trim(),
      bullet: raw.split("\n").some((line) => bulletLine.test(line)),
    }))
    .filter((block) => block.text !== "" || block.bullet);
  const hasBullet = blocks.some((block) => block.bullet);
  const prose = blocks.filter((block) => !block.bullet);
  const longest = longestProseRun(rawBlocks);
  const problems: string[] = [];
  if (size > maxSummary) problems.push(`Summary has ${size} non-preview characters (limit ${maxSummary}).`);
  if (longest > maxParagraph) problems.push(`Summary has a ${longest}-character paragraph (limit ${maxParagraph}).`);
  if (prose.length >= 3 && !hasBullet) problems.push(`Summary has ${prose.length} prose paragraphs without a list.`);
  if (problems.length)
    return `${problems.join(" ")} Cut to <=${maxSummary} chars outside Cleanup: previews, break prose walls into short "- " bullets, and omit raw /tmp folder lists.`;
}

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
