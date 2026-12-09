import path from "node:path";
import { scratch } from "../guard/paths.ts";
import { owners, readOnly } from "../guard/policy.ts";
import type { Owner } from "./gate.ts";

const refused = [
  "ask_question",
  "define_subagent",
  "invoke_subagent",
  "send_message",
  "manage_subagents",
  "schedule",
  "swarm",
  "run_workflow",
];

const replies = [
  "The user reads your replies in a terminal about 100 columns wide, and a wrapped line makes them lose their place.",
  "- Use `##` for sections, `###` for groups, and `####` for an item that needs several lines; under a heading, write mostly one-line bullets with nested detail.",
  "- Fit each bullet and sentence in about 85 cells; split a long one at a comma into a child bullet.",
  "- Don't open bullets with `**Headline:**` labels, and bold only a few words in a reply.",
  "- Tick only literals the user might copy, run, or open, about two per line; name skills, agents, tools, sessions, and concepts in plain words.",
  "- Link only what opens something, a few per reply; write a path longer than about 40 cells as a link labeled with its file name.",
];

export function preface(owner: Owner) {
  const lines = [
    "Tool names in your brief map to yours: `shell` is `run_command`, `read` is `read_file`, `write` is `write_file`, and `edit` or `patch` is `edit_file`.",
    "- Other tools in a brief are `mcp_opencode_<name>`, such as `mcp_opencode_grep`; a tool missing from your list is unavailable.",
    "- `execute` is unavailable, so call each tool directly instead of scripting tool calls.",
    "- `search_web` searches the web. `manage_task` can list, check, or kill background commands, but not send them input.",
    `- ${refused.map((name) => `\`${name}\``).join(", ")} are refused. Ask the user with \`mcp_opencode_question\`, or in your reply when your list lacks it; delegate with \`mcp_opencode_subagent\` when your list has it.`,
    "- A subagent runs in the background; its result arrives later in a `<background-result>` message from OpenCode, not from the user.",
  ];
  if (!owner.session || !readOnly(owner.agent))
    return [
      ...lines,
      "- `$OPENCODE_SCRATCH` is unset in `run_command`; put scratch files under `/tmp/opencode/`.",
      ...(owners.has(owner.agent ?? "") ? replies : []),
    ].join("\n");
  const dir = path.join(scratch, owner.session);
  return [
    ...lines,
    `- You are read-only. \`run_command\` runs offline in a sandbox that can write only under your scratch directory ${dir}, which it names \`$OPENCODE_SCRATCH\`; its \`tmp/\` and \`cache/\` hold throwaway files.`,
    `- \`write_file\` writes only regular files directly in ${dir}, and \`edit_file\` is refused.`,
  ].join("\n");
}
