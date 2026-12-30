import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Effect, Schema } from "effect";
import { statSync } from "node:fs";
import path from "node:path";
import { expand } from "../guard/paths.ts";
import { review } from "../guard/review.ts";
import { entry } from "../guard/secrets.ts";
import { mint } from "../question/ledger.ts";
import { caps, Line } from "../question/rpc.ts";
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
  reason: Line(caps.text).annotate({
    description: "One line on the card: what this does and why.",
  }),
  cwd: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to run in. Defaults to the session's.",
  }),
  expects: Schema.optionalKey(Schema.String).annotate({
    description:
      "What he will have to type or answer, never a secret to enter, and any secret the output will show. Leave it out when nothing is.",
  }),
  insist: Schema.optionalKey(Line(200)).annotate({
    description:
      "Only after an earlier message's refusal of these same commands offered it: one line of at most 200 characters on what you tried instead and why nothing else works. Cullyn reads it on the card.",
  }),
});

const description = [
  "Ask Cullyn to run commands, from his phone or his desk. He can watch, type his `sudo` password and answers, and stop it. Use it for anything that needs root, his passkey or his answers, `secret` for any token, key or password he must hand over, and the shell for everything else.",
  "It opens a card and returns its ID at once. Keep working: his answer and the result arrive as notices, so never poll or call it again for the same commands.",
  "When every command is `sudo` and plain words, he approves the whole set with one passkey tap and none of them can read input. Otherwise the commands run in one shell terminal, and each `sudo` inside asks him for its own tap.",
  'Run a script directly, `sudo ./fix.sh` and not `sudo sh fix.sh`, so root runs exactly the file he approved. Its `$0` is then `/proc/self/fd/3`, so find its folder with `dirname "$(readlink -f "$0")"`.',
  "The result says which command stopped it, its exit code and the last output from before he typed anything.",
  "Guard checks these commands as it does in the shell. When it refuses, do what the refusal suggests. Some refusals also offer `insist`, for when nothing else works.",
  "Get any approval the user or repository requires first. Don't use it to push, deploy, post or buy; those go through `publish`.",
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

type Block = { readonly text: string; readonly raise?: readonly string[] };

async function screened(commands: readonly string[], agent: string, cwd: string) {
  const found = await Promise.all(
    commands.map(async (command): Promise<Block[]> => {
      const result = await review({ tool: "shell", input: { command, workdir: cwd }, agent, directory: cwd });
      if ("problem" in result) return [{ text: `\`${command}\`: ${result.problem}`, raise: result.raise }];
      if (result.push || result.merges?.length)
        return [{ text: `\`${command}\` pushes or lands commits; use \`publish\` or the shell instead` }];
      const asks = entry(command);
      return asks ? [{ text: `\`${command}\`: ${asks.problem}`, raise: asks.raise }] : [];
    }),
  );
  return found.flat();
}

declare global {
  var runRefusals: Map<string, string> | undefined;
}

globalThis.runRefusals ??= new Map();
const refusals = globalThis.runRefusals;

const offer =
  "Do that instead if it can do the job. Only if nothing else works, call `run` again with the same commands and folder, and say in `insist` what you tried and why nothing else works. That opens a card for Cullyn to decide.";

function settle(blocks: readonly Block[], key: string, messageID: string, insist?: string) {
  if (!blocks.length) return [];
  const text = blocks.map((block) => block.text).join("\n");
  if (!blocks.every(({ raise }) => raise)) throw new Error(text);
  const refused = refusals.get(key) ?? messageID;
  if (insist && refused !== messageID) {
    refusals.delete(key);
    return [...new Set(blocks.flatMap(({ raise = [] }) => raise))];
  }
  refusals.set(key, refused);
  throw new Error(`${text}\n${offer}`);
}

function pitch({ reason, insist }: typeof Input.Type, raised: readonly string[]) {
  if (!raised.length) return { text: reason, line: reason };
  const lines = [reason, `Guard blocks it: ${raised.join("; ")}.`, `Agent insists: ${insist}`];
  const line = lines.join(" · ");
  const over = Array.from(line).length - caps.text;
  if (over > 0)
    throw new Error(
      `the card must show \`reason\`, why guard blocks it and \`insist\` in ${caps.text} characters; cut ${over} from \`reason\` or \`insist\`, or ask for fewer commands at once`,
    );
  return { text: lines.join("\n"), line };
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
      const key = JSON.stringify([context.sessionID, cwd, ...input.commands]);
      const raised = yield* Effect.tryPromise({
        try: async () =>
          settle(await screened(input.commands, context.agent, cwd), key, context.messageID, input.insist),
        catch: failed,
      });
      const id = mint();
      yield* Effect.gen(function* () {
        const { text, line } = yield* Effect.try({ try: () => pitch(input, raised), catch: failed });
        yield* ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: "run",
          resources: [...input.commands],
          source: { type: "tool", messageID: context.messageID, id: context.id },
        });
        const start = async () => {
          const opened = await open({
            run: id,
            session_id: context.sessionID,
            title: label(session.title),
            commands: input.commands,
            reason: line,
            cwd,
            ...(input.expects ? { expects: input.expects } : {}),
            shell: shell(),
            path: process.env.PATH ?? "/usr/local/bin:/usr/bin",
          });
          return { terminal: { command: input.commands.join("\n"), cwd: opened.cwd }, digest: opened.digest };
        };
        const card = {
          header: input.commands.every((command) => command.startsWith("sudo ")) ? "Run as root" : "Run",
          text,
          context: input.expects ?? "",
          options: [{ label: runIt }, { label: mine }],
          wait: true,
          approval: true,
        };
        yield* Effect.tryPromise({ try: () => core.ask([card], context, { id, start }), catch: failed });
      }).pipe(Effect.tapError(() => Effect.sync(() => raised.length && refusals.set(key, ""))));
      adopt(id);
      return {
        content: `Asked ${id}. Keep working; his answer and the result arrive as notices.`,
        metadata: { run: id },
      };
    }),
});
