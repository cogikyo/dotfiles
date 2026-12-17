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

export function preface() {
  return [
    "OpenCode tool names in the instructions below and in your messages map to yours: `shell` is `run_command`, `read` is `read_file`, `write` is `write_file`, and `edit` or `patch` is `edit_file`.",
    "- Other OpenCode tools are `mcp_opencode_<name>`, such as `mcp_opencode_grep`; a tool missing from your list is unavailable.",
    "- `mcp_opencode_execute` is the Code Mode `execute` tool described below. Most of its catalog tools are also in your list as `mcp_opencode_<namespace>_<name>`, so call one directly when it is listed, or script several in `execute`.",
    "- `search_web` searches the web. `manage_task` can list, check, or kill background commands, but not send them input.",
    `- ${refused.map((name) => `\`${name}\``).join(", ")} are refused. For ordinary questions use \`mcp_opencode_questions\` when listed, otherwise ask in your reply if permitted. Delegate with \`mcp_opencode_subagent\` when listed.`,
    "- A subagent runs in the background; its result arrives later in a `<background-result>` message from OpenCode, not from the user.",
  ].join("\n");
}
