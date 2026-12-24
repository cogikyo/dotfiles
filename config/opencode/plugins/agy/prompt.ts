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

export const landing =
  "Only `mcp_opencode_shell` can land a local Publish release. Send the current approval's exact command alone, once, in the foreground with the stated `workdir`. If the tool is unavailable or the result is uncertain, stop and report it. Never fall back to `run_command`, retry, or infer approval use from HEAD.";

// agy runs these as its own commands anywhere in a prompt, even in a code block, unless they're in backticks.
const commands = /(?<!\S)\/(boost|browser|goal|grill-me|learn|plan|schedule|teamwork)(?!\S)/g;

export function quoted(text: string) {
  return text.replace(commands, "`$&`");
}

export function preface() {
  return [
    "OpenCode tool names in the instructions below and in your messages map to yours: `shell` for ordinary commands is `run_command`, `read` is `read_file`, `write` is `write_file`, and `edit` or `patch` is `edit_file`.",
    `- ${landing}`,
    "- Other OpenCode tools are `mcp_opencode_<name>`, such as `mcp_opencode_grep`; a tool missing from your list is unavailable.",
    "- `mcp_opencode_execute` is the Code Mode `execute` tool described below. Call its catalog tools and `search` inside `mcp_opencode_execute`.",
    "- `search_web` searches the web. `manage_task` can list, check, or kill background commands, but not send them input.",
    `- ${refused.map((name) => `\`${name}\``).join(", ")} are refused. For ordinary questions use \`mcp_opencode_questions\` when listed, otherwise ask in your reply if permitted. Delegate with \`mcp_opencode_subagent\` when listed.`,
    "- Antigravity's rule about linking every file doesn't apply here. Write file references as plain `path:line` text, never `file://` links.",
    "- A subagent runs in the background; its result arrives later in a `<background-result>` message from OpenCode, not from the user.",
    "- Ignore any `[Notice]` that a server restart stopped all your subagents and background tasks. It appears whenever this conversation reopens. OpenCode subagents and `mcp_opencode_shell` jobs keep running. Check a `run_command` background command before starting it again.",
  ].join("\n");
}
