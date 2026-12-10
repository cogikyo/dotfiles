import path from "node:path";
import { scratch } from "../guard/paths.ts";
import { readOnly } from "../guard/policy.ts";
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

export function preface(owner: Owner) {
  const lines = [
    "OpenCode tool names in the instructions below and in your messages map to yours: `shell` is `run_command`, `read` is `read_file`, `write` is `write_file`, and `edit` or `patch` is `edit_file`.",
    "- Other OpenCode tools are `mcp_opencode_<name>`, such as `mcp_opencode_grep`; a tool missing from your list is unavailable.",
    "- These directions override any instruction below about `execute` or Code Mode: `execute` is unavailable, so call listed tools directly using the mappings above.",
    "- `search_web` searches the web. `manage_task` can list, check, or kill background commands, but not send them input.",
    `- ${refused.map((name) => `\`${name}\``).join(", ")} are refused. Ask the user with \`mcp_opencode_question\`, or in your reply when your list lacks it; delegate with \`mcp_opencode_subagent\` when your list has it.`,
    "- A subagent runs in the background; its result arrives later in a `<background-result>` message from OpenCode, not from the user.",
  ];
  if (!owner.session || !readOnly(owner.agent))
    return [
      ...lines,
      "- `$OPENCODE_SCRATCH` is unset in `run_command`; put scratch files under `/tmp/opencode/`.",
    ].join("\n");
  const dir = path.join(scratch, owner.session);
  return [
    ...lines,
    `- You are read-only. \`run_command\` runs offline in a sandbox that can write only under your scratch directory ${dir}, which it names \`$OPENCODE_SCRATCH\`; its \`tmp/\` and \`cache/\` hold throwaway files.`,
    `- \`write_file\` writes only regular files directly in ${dir}, and \`edit_file\` is refused.`,
  ].join("\n");
}
