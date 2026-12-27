import path from "node:path";
import { standing } from "../compact/live.ts";
import { paths } from "../sessions/reach.ts";
import type { Question } from "./ledger.ts";
import { caps, type Ask } from "./rpc.ts";

const lost = "Still lost";
const scratch = "/tmp/opencode/";

export function reading(ask: Ask): Ask {
  const { read, options = [{ label: "Got it" }] } = ask;
  if (!read) return ask;
  const choices = options.some(({ label }) => label === lost) ? options : [...options, { label: lost }];
  if (choices.length > caps.options)
    throw new Error(
      `questions: a \`read\` card adds “${lost}”, so pass at most ${caps.options - 1} options (on "${ask.header}")`,
    );
  const mark = `[Read this first](${read.link})`;
  const context = ask.context.endsWith(`\n${mark}`) || ask.context === mark ? ask.context : `${ask.context}\n\n${mark}`;
  const over = Array.from(context).length - caps.context;
  if (over > 0)
    throw new Error(`questions: cut ${over} characters from \`context\` to fit the page link (on "${ask.header}")`);
  return { ...ask, options: choices, context };
}

export function starts(tool: string, input: unknown, directory: string, sessionID: string) {
  const given: Record<string, unknown> = typeof input === "object" && input !== null ? { ...input } : {};
  switch (tool) {
    case "publish":
    case "run":
      return true;
    case "workflow":
      return ["propose", "change", "yes"].some((key) => given[key] !== undefined);
    case "subagent":
      return typeof given.agent === "string" && given.agent.startsWith("build/");
    case "edit":
    case "write":
    case "patch": {
      const files = [...paths({ name: tool, input: JSON.stringify(given), directory })];
      const notes = standing(sessionID);
      return (
        !files.length ||
        files.some((file) => {
          const target = path.resolve(directory, file);
          return target !== notes && !target.startsWith(scratch);
        })
      );
    }
  }
  return false;
}

export const held = ({ id, header }: Question) =>
  `Cullyn is still reading the page on ${id} ("${header}"), so until he answers you can only read, search, scout, review, run shell commands, send mail and write under ${scratch} or to your own standing file. If he has replied in chat, close the card first.`;

export function told({ read, approval, settled }: Question) {
  if (!read || settled?.by !== "user") return [];
  if (settled.choices?.includes(lost))
    return [
      "He's still lost, so rewrite the part he's stuck on instead of adding to it, send the new page and ask again before anything else.",
    ];
  if (approval && settled.choices) return [];
  if (settled.text || !settled.choices)
    return ["Act on his reply. Send another page only if he says he's still lost. His words alone approve nothing."];
  return ["He has read the page. Go on with work already approved; this approves nothing new."];
}
