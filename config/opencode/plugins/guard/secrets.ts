import path from "node:path";
import { argv, launches } from "./shell.ts";

type Args = readonly string[];
type Prompt = { readonly words: Args; readonly when?: (args: Args) => boolean };

const pastes = (args: Args) => args.some((arg) => /^--paste(?:$|=(?!(?:false|0|no)$))/iu.test(arg));
const unfiled = (args: Args) => !args.some((arg) => /^--identity(?:$|=)/u.test(arg));

const prompts: Record<string, readonly Prompt[]> = {
  cogictl: [
    { words: ["secret", "set"] },
    { words: ["telegram", "token"] },
    { words: ["cloudflare", "token", "apply"], when: pastes },
    { words: ["backup", "cold-drill"], when: unfiled },
    { words: ["backup", "restore"], when: unfiled },
  ],
  dctl: [{ words: ["secret", "set"] }, { words: ["secrets", "verify-phrase"] }],
};

const plain = /^(?:sudo )?(?:cogictl|dctl)(?: (?:~\/)?[\w@%+=:,./-]+)+$/u;

const problem =
  "it asks Cullyn to type a secret into a terminal. Try the `secret` tool, which takes only the secrets on cogictl's list. If it refuses this one, hold this step and ask COGICTL. If the command makes the value itself or reads it from a pipe, it needs nothing from him, so use the shell";

function matches(args: Args, { words, when }: Prompt) {
  const given = args.filter((arg) => !arg.startsWith("-"));
  return words.every((word, at) => given[at] === word) && (!when || when(args));
}

export function entry(source: string) {
  const asks = launches(source).some(({ command: [name, ...args] }) =>
    (prompts[path.basename(name)] ?? []).some((prompt) => matches(argv(args), prompt)),
  );
  if (!asks) return undefined;
  return { problem, raise: plain.test(source) ? ["it asks you to type a secret into a terminal"] : undefined };
}
