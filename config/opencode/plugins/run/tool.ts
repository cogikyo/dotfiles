import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Effect, Schema } from "effect";
import { statSync } from "node:fs";
import path from "node:path";
import { expand } from "../guard/paths.ts";
import { review } from "../guard/review.ts";
import { mint } from "../question/ledger.ts";
import type { Service } from "../question/service.ts";
import { mine, open, runIt } from "./runner.ts";
import { label } from "./text.ts";

const Input = Schema.Struct({
  commands: Schema.Array(Schema.String.check(Schema.isMinLength(1)))
    .check(Schema.isMinLength(1), Schema.isMaxLength(8))
    .annotate({
      description:
        "1 to 8 commands, one line each, run in order and stopped at the first failure. Together at most 1,500 characters; put anything longer in a script.",
    }),
  reason: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "One line on the card: what this does and why.",
  }),
  cwd: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to run in. Defaults to the session's.",
  }),
  expects: Schema.optionalKey(Schema.String).annotate({
    description:
      "What he will have to type or answer, and any secret the output will show. Leave it out when nothing is.",
  }),
});

const description = [
  "Ask Cullyn to run commands, from his phone or his desk. He can watch, type passwords and answers, and stop it. Use it for anything that needs root or his input, and the shell for everything else.",
  "It opens a card and returns its ID at once. Keep working: his answer and the result arrive as notices, so never poll or call it again for the same commands.",
  "When every command is `sudo` and plain words, he approves the whole set with one passkey tap and none of them can read input. Otherwise the commands run in one shell terminal, and each `sudo` inside asks him for its own tap.",
  'Run a script directly, `sudo ./fix.sh` and not `sudo sh fix.sh`, so root runs exactly the file he approved. Its `$0` is then `/proc/self/fd/3`, so find its folder with `dirname "$(readlink -f "$0")"`.',
  "The result says which command stopped it, its exit code and the last output from before he typed anything.",
  "Get any approval the user or repository requires first. Don't use it to push, deploy or post; those go through `publish`.",
  "Only top-level sessions can call it. A child returns the commands to its parent as a blocker.",
].join(" ");

function shell() {
  const own = process.env.SHELL;
  const usable =
    own && !["fish", "nu"].includes(path.basename(own)) && statSync(own, { throwIfNoEntry: false })?.isFile();
  return usable ? own : (Bun.which("bash") ?? "/bin/sh");
}

const failed = (error: unknown) =>
  new Tool.Error({ message: `run: ${error instanceof Error ? error.message : String(error)}` });

async function screened(commands: readonly string[], agent: string, cwd: string) {
  for (const command of commands) {
    const found = await review({ tool: "shell", input: { command, workdir: cwd }, agent, directory: cwd });
    if ("problem" in found) throw new Error(`\`${command}\`: ${found.problem}`);
    if (found.push || found.merges?.length)
      throw new Error(`\`${command}\` pushes or lands commits; use \`publish\` or the shell instead`);
  }
}

export const tool = (ctx: Plugin.Context, core: Service, adopt: (id: string) => void) => ({
  name: "run",
  description,
  input: Input,
  options: { codemode: false },
  execute: (input: typeof Input.Type, context: Tool.Context) =>
    Effect.gen(function* () {
      const session = yield* ctx.session.get({ sessionID: context.sessionID }).pipe(Effect.orDie);
      if (session.parentID)
        return yield* failed("only top-level sessions can call it; return the commands to your parent as a blocker");
      const cwd = path.resolve(session.location.directory, expand(input.cwd ?? "."));
      yield* Effect.tryPromise({ try: () => screened(input.commands, context.agent, cwd), catch: failed });
      yield* ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: "run",
        resources: [...input.commands],
        source: { type: "tool", messageID: context.messageID, id: context.id },
      });
      const id = mint();
      const start = async () => {
        const opened = await open({
          run: id,
          session_id: context.sessionID,
          title: label(session.title),
          commands: input.commands,
          reason: input.reason,
          cwd,
          ...(input.expects ? { expects: input.expects } : {}),
          shell: shell(),
          path: process.env.PATH ?? "/usr/local/bin:/usr/bin",
        });
        return { terminal: { command: input.commands.join("\n"), cwd: opened.cwd }, digest: opened.digest };
      };
      const card = {
        header: input.commands.every((command) => command.startsWith("sudo ")) ? "Run as root" : "Run",
        text: input.reason,
        context: input.expects ?? "",
        options: [{ label: runIt }, { label: mine }],
        wait: true,
        approval: true,
      };
      yield* Effect.tryPromise({ try: () => core.ask([card], context, { id, start }), catch: failed });
      adopt(id);
      return {
        content: `Asked ${id}. Keep working; his answer and the result arrive as notices.`,
        metadata: { run: id },
      };
    }),
});
