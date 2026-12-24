import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Plugin } from "@opencode/plugin";

const names = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

// zsh reads `$rev:cmds/x` as a modifier and drops the `c`. One letter, as in `$file:t` or `$file:r.png`, is meant.
const eaten = /\$(\w+)(?=:(?!gs\/)[aAcefFghlpPqQrstuwWxX][A-Za-z])/y;
const escape = /\\[^]/y;
// An escape, `$'…'`, single quotes, a comment or a heredoc with a quoted end word.
const literal = /\\[^]|\$'(?:\\[^]|[^'\\])*'|'[^']*'|(?<=^|[\s;(])#.*|<<-?[ \t]*(['"])(\w+)\1[^]*?\n\t*\2(?=\n|$)/y;

/** Writes `$rev:path` as `${rev}:path` wherever zsh would expand it. */
export function braced(command: string) {
  const outer: boolean[] = [];
  let quoted = false;
  let out = "";
  let at = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(command);
    if (match) at = pattern.lastIndex;
    return match;
  };
  while (at < command.length) {
    const kept = take(quoted ? escape : literal);
    const variable = kept ? null : take(eaten);
    if (kept || variable) {
      out += kept ? kept[0] : `\${${variable?.[1]}}`;
      continue;
    }
    const char = command[at++];
    out += char;
    if (char === '"') quoted = !quoted;
    else if (char === "(" && (!quoted || command[at - 2] === "$")) {
      outer.push(quoted);
      quoted = false;
    } else if (char === ")" && !quoted) quoted = outer.pop() ?? false;
  }
  return out;
}

export default Plugin.define({
  id: "env",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", ({ tool, input }) => {
      if (tool !== "shell" || typeof input !== "object" || input === null) return;
      const shell = input as { command?: unknown };
      if (typeof shell.command === "string") shell.command = braced(shell.command);
    });
    await ctx.shell.hook("create.before", (shell) => {
      for (const name of names) {
        const host = shell.env[`HOST_${name}`];
        if (host === undefined) continue;
        delete shell.env[`HOST_${name}`];
        if (host) shell.env[name] = host;
        else delete shell.env[name];
      }
      // kitty's own variables lead to the terminal Cullyn answers cards in.
      for (const name of Object.keys(shell.env)) if (name.startsWith("KITTY_")) delete shell.env[name];
      const limited = join(import.meta.dir, "limit", basename(shell.shell));
      if (process.platform === "linux" && shell.env.PATH && existsSync(limited)) shell.shell = limited;
    });
  },
});
