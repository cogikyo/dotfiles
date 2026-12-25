import { readdirSync } from "node:fs";
import path from "node:path";
import { expand, home, located, within } from "./paths.ts";
import { argv, type Launch, options, type Spec, units, wrapped } from "./shell.ts";

const words = (list: string) => new Set(list.split(" "));

const runs = path.join(process.env.XDG_STATE_HOME || path.join(home, ".local/state"), "run");
const runsText = /(?:\.local\/state|XDG_STATE_HOME\}?)\/run(?![\w.-])|\/ganglia-(?:lab|opencode)\/runs\.sock/u;
const windowText = /\/tmp\/kitty|(?<![\w-])kitty-\d+(?![\w.-])|\.socket\.sock/u;
const windowFile = /^\/tmp\/kitty-|\.socket\.sock/u;
const ours = ["cardrun-qst_00000000.service", "ganglia-lab.service", "ganglia-opencode.service", "turnkey.service"];
const named = /^(?:cardrun|ganglia|turnkey)(?![a-z])/u;
const globbed = /[*?[{]/u;
const braced = /\{[^{}\s]*,[^{}\s]*\}/u;

const typists = words("wtype ydotool dotool dotoolc xdotool");
const inspectors = words("ls stat readlink realpath file sha256sum which type test [ echo");
const systemctlReads = words(
  "status show cat is-active is-failed is-enabled list-units list-dependencies list-unit-files help",
);
const systemctlSpec: Spec = {
  short: "HMPnopt",
  long: "host machine property lines output type state legend timestamp".split(" "),
};
const systemctlKnown = new Set([
  ...systemctlSpec.long,
  ..."H M P n o p t a l q r h".split(" "),
  ..."user system all full plain value failed quiet recursive reverse after before with-dependencies".split(" "),
  ..."no-pager no-legend no-ask-password help version".split(" "),
]);
const tmuxSpec: Spec = { short: "LST", long: [] };
const tmuxKnown = words("L S T N u 2 V");
const tmuxReads = /^(?:ls|list-\w+|has|has-session|show-\w+|capture-pane|capturep)$/u;
const hyprctlReads = new Set([
  ..."activewindow activeworkspace animations binds clients configerrors cursorpos decorations devices".split(" "),
  ..."getoption getprop globalshortcuts instances layers layouts locked monitors rollinglog splash status".split(" "),
  ..."submap systeminfo version workspacerules workspaces".split(" "),
]);
const hyprctlPlain = words("-j -q --quiet -f --follow -h --help");
const hyprctlInstance = words("-i --instance");

export const runsReason =
  "Cullyn's run cards keep their commands and results in `~/.local/state/run`; agents must not touch it, the runner's sockets or `cardrun`. Use the `run` tool, whose result arrives as a notice";
const service =
  "agents must not start, stop, signal or edit `cardrun-*`, `ganglia-*` or `turnkey*` units, since they carry Cullyn's approvals; `cogictl` updates them. To read one, use `status`, `show`, `cat`, `is-active` or `list-units` with common options";
const typing =
  "agents must not type, press keys or run programs on Cullyn's desktop, since that could approve something as him; `hyprctl` and `tmux` may only read, and browser checks go through `verify/browser`";

export const softSurfaces: ReadonlyMap<string, string> = new Map([
  [service, "it can start, stop or change units that carry your approvals"],
  [typing, "it can type, press keys or run programs on your desktop, which could approve something as you"],
]);

export const runsFile = (file: string) => within(file, runs) || runsText.test(file);

const unit = (word: string) => {
  const name = path.basename(word);
  return named.test(name) || (globbed.test(name) && ours.some((one) => new Bun.Glob(name).match(one)));
};

const systemctl = (args: readonly string[]) => {
  const { next, found } = options(args, 0, systemctlSpec);
  return found.every(({ flag }) => systemctlKnown.has(flag)) && systemctlReads.has(args[next] ?? "list-units");
};

const tmux = (args: readonly string[]) => {
  const { next, found } = options(args, 0, tmuxSpec);
  return (
    found.every(({ flag }) => tmuxKnown.has(flag)) &&
    (args[next] === undefined ? found.some(({ flag }) => flag === "V") : tmuxReads.test(args[next])) &&
    !args.some((arg) => arg.endsWith(";") || arg.includes("#("))
  );
};

const hyprctl = (args: readonly string[]) => {
  const [verb, ...rest] = args.filter(
    (arg, i) => !hyprctlPlain.has(arg) && !hyprctlInstance.has(arg) && !hyprctlInstance.has(args[i - 1]),
  );
  return verb === undefined || (hyprctlReads.has(verb) && !rest.some((arg) => /^-|--batch/u.test(arg)));
};

/** Whether a glob singles out this file. One like `/tmp/*` that also takes its neighbours is only a listing. */
function picks(glob: string, file: string) {
  const depth = file.split("/").length;
  const pattern = new Bun.Glob(glob.split("/").slice(0, depth).join("/"));
  return pattern.match(file) && !pattern.match(path.join(path.dirname(file), "opencode"));
}

const windows = () => readdirSync("/tmp").flatMap((name) => (name.startsWith("kitty-") ? [`/tmp/${name}`] : []));

function judge(file: string) {
  if (runsFile(file)) return runsReason;
  if (windowFile.test(file)) return typing;
  if (!globbed.test(file)) return undefined;
  if (picks(file, runs)) return runsReason;
  return file.startsWith("/tmp/") && ["/tmp/kitty-1", ...windows()].some((one) => picks(file, one))
    ? typing
    : undefined;
}

function real(file: string) {
  try {
    return located(file);
  } catch {
    return file;
  }
}

/** The files an argument may name, such as both parts of `UNIX-CONNECT:/a/b,fork`. */
const files = (arg: string, dirs: readonly string[]) =>
  arg
    .split(braced.test(arg) ? /[^\w.~/@%+*?[\]{},-]+/u : /[^\w.~/@%+*?[\]-]+/u)
    .filter(Boolean)
    .map(expand)
    .flatMap((piece) =>
      path.isAbsolute(piece) ? [path.normalize(piece)] : dirs.map((dir) => path.resolve(dir, piece)),
    );

const runner = (file: string) => file.startsWith("/nix/store/") && path.basename(file) === "cardrun";

export function* surfaces({ command, words: whole, dir, dirs }: Launch) {
  const [name, ...rest] = command;
  const args = argv(rest);
  const bases = dirs ? [...dirs] : dir === undefined ? [] : [dir];
  const typed = whole?.at(-command.length) ?? name;
  const programs = new Set([
    name,
    ...(typed.includes("/") ? files(typed, bases).map((file) => path.basename(real(file))) : []),
  ]);
  const is = (program: string) => programs.has(program);

  if (is("cardrun") && args.join() !== "list") yield runsReason;
  if (typists.intersection(programs).size || args.some((arg) => arg.includes("/dev/uinput"))) yield typing;
  if (is("hyprctl") && !hyprctl(args)) yield typing;
  if (is("kitty") && !["--version", "-v", "--help", "-h"].includes(args[0] ?? "")) yield typing;
  if (is("kitten") && args.some((arg) => arg.startsWith("@"))) yield typing;
  if (is("tmux") && !tmux(args)) yield typing;
  if (is("screen") && !["-ls", "-list", "-v", "--version"].includes(args.join())) yield typing;
  if ((is("pkill") || is("killall")) && args.some(unit)) yield service;
  if (is("systemctl") && args.some(unit) && !systemctl(args)) yield service;
  if (is("systemd-run") && units(command).some(unit)) yield service;

  const links = !inspectors.has(name) && !wrapped(command).length;
  for (const arg of rest) {
    if (runsText.test(arg)) yield runsReason;
    if (windowText.test(arg)) yield typing;
    for (const file of files(arg, bases)) {
      const target = real(file);
      const reason = judge(file) ?? judge(target) ?? (links && runner(target) ? runsReason : undefined);
      if (reason) yield reason;
    }
  }
}

/** The command with `$HOME` and other folders from the environment spelled out, so paths in it can be resolved. */
export const spelled = (source: string) =>
  source.replace(/\$(?:\{(\w+)\}|(\w+))/gu, (text, braces?: string, bare?: string) => {
    const name = braces ?? bare ?? "";
    const value = process.env[`HOST_${name}`] ?? process.env[name] ?? "";
    return /^\/[\w./@+-]*$/u.test(value) ? value : text;
  });
