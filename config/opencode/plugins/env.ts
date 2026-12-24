import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Plugin } from "@opencode/plugin";

const names = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

// zsh reads `$rev:cmds/x` as a modifier and drops the `c`. A lone one, as in `$file:t` or `$file:r.png`, is meant.
const eaten = /\$(?<name>[A-Za-z_]\w*|\d+)(?=:[fFgw]?[aAcehlPqQrstu][A-Za-z])/;
const every = new RegExp(eaten, "g");
const bare = /<<-?[ \t]*(?<tag>[\w.-]+)[^]*?\n\t*\k<tag>(?=\n|$)/;
const literal = [
  /\\[^]/,
  /\$'(?:\\[^]|[^'\\])*'/,
  /'[^']*'/,
  /(?<=^|[\s;()|&])#.*/,
  /<<-?[ \t]*(?:(?<mark>['"])(?<end>.+?)\k<mark>|\\(?<word>[\w.-]+))[^]*?\n\t*\k<end>\k<word>(?=\n|$)/,
];
const tokens = (...patterns: RegExp[]) => new RegExp(patterns.map(({ source }) => source).join("|"), "y");
const outside = tokens(
  ...literal,
  new RegExp(`(?<body>${bare.source})`),
  eaten,
  /(?<open>\$?\()|(?<close>\))|(?<quote>")|[^]/,
);
const inside = tokens(/\\[^]/, eaten, /(?<open>\$\()|(?<quote>")|[^]/);

/** Writes `$rev:path` as `${rev}:path` wherever zsh would expand it. */
export function braced(command: string) {
  const outer: boolean[] = [];
  let quoted = false;
  let out = "";
  for (let at = 0; at < command.length;) {
    const token = quoted ? inside : outside;
    token.lastIndex = at;
    const { 0: text, groups: { name, body, open, close, quote } = {} } = token.exec(command)!;
    at = token.lastIndex;
    out += name ? `\${${name}}` : body ? body.replace(every, "${$1}") : text;
    if (open) outer.push(quoted);
    if (open) quoted = false;
    else if (close) quoted = outer.pop() ?? false;
    else if (quote) quoted = !quoted;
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
