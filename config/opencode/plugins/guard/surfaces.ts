import path from "node:path";
import { home, within } from "./paths.ts";
import type { Command } from "./shell.ts";

const runs = path.join(process.env.XDG_STATE_HOME || path.join(home, ".local/state"), "run");
const runsText = /(?:\.local\/state|XDG_STATE_HOME\}?)\/run(?![\w.-])|\/ganglia-(?:lab|opencode)\/runs\.sock/u;
const ours = ["cardrun-qst_00000000.service", "ganglia-lab.service", "ganglia-opencode.service", "turnkey.service"];
const named = /^(?:cardrun|ganglia|turnkey)(?![a-z])/u;
const reading = new Set([
  "status",
  "show",
  "cat",
  "is-active",
  "is-failed",
  "is-enabled",
  "list-units",
  "list-dependencies",
  "list-unit-files",
  "help",
]);
const typists = new Set(["wtype", "ydotool", "dotool", "dotoolc", "xdotool"]);
const systemctlValued = new Set(
  "-H -M -P -n -o -p -s -t --host --job-mode --kill-value --kill-whom --legend --lines --machine --output --property --root --signal --state --type --what".split(
    " ",
  ),
);
const tmuxValued = new Set(["-L", "-S", "-T", "-c", "-f"]);
const tmuxReading = /^(?:ls|list-\w+|has|has-session|show-\w+|capture-pane|capturep)$/u;
const hyprland = /exec|send_?(?:shortcut|key)|\bpass\b|\bglobal\b|\bbind|\bplugin\b/iu;
const sockets = /\/tmp\/kitty|\.socket\.sock/u;

export const runsReason =
  "Cullyn's run cards keep their commands and results in `~/.local/state/run`; agents must not touch it, the runner's sockets or `cardrun`. Use the `run` tool, whose result arrives as a notice";
const service =
  "agents must not start, stop, signal or edit `cardrun-*`, `ganglia-*` or `turnkey*` units, since they carry Cullyn's approvals; `cogictl` updates them";
const typing =
  "agents must not type, press keys or run programs on Cullyn's desktop, since that could approve something as him; use `verify/browser` for browser checks";

export const runsFile = (file: string) => within(file, runs) || runsText.test(file);

const unit = (word: string) =>
  named.test(word) || (/[*?[]/u.test(word) && ours.some((name) => new Bun.Glob(word).match(name)));

/** What a program is told to do: its first word that isn't an option or an option's value. */
const verb = (args: readonly string[], valued: ReadonlySet<string>) =>
  args.find((arg, i) => !arg.startsWith("-") && !valued.has(args[i - 1] ?? ""));

const tmux = (args: readonly string[]) =>
  args.join() === "-V" || (tmuxReading.test(verb(args, tmuxValued) ?? "") && !args.some((arg) => arg.endsWith(";")));

const systemctl = (args: readonly string[]) => reading.has(verb(args, systemctlValued) ?? "list-units");

export function surface([name, ...args]: Command) {
  const program = path.basename(name);
  if ((program === "cardrun" && args.join() !== "list") || args.some((arg) => runsText.test(arg))) return runsReason;
  if (typists.has(program) || args.some((arg) => arg.includes("/dev/uinput"))) return typing;
  if (program === "hyprctl" && args.some((arg) => hyprland.test(arg))) return typing;
  if (args.some((arg) => sockets.test(arg))) return typing;
  if (program === "kitty" && !["--version", "-v", "--help", "-h"].includes(args[0] ?? "")) return typing;
  if (program === "kitten" && args.some((arg) => arg.startsWith("@"))) return typing;
  if (program === "tmux" && !tmux(args)) return typing;
  if (program === "screen" && !["-ls", "-list", "-v", "--version"].includes(args.join())) return typing;
  if (["pkill", "killall"].includes(program) && args.some(unit)) return service;
  if (program === "systemctl" && args.some(unit) && !systemctl(args)) return service;
  if (
    program === "systemd-run" &&
    args.some(
      (arg, i) =>
        unit(arg.replace(/^(?:--unit=|-u)/u, "")) &&
        (/^(?:--unit=|-u)/u.test(arg) || ["-u", "--unit"].includes(args[i - 1])),
    )
  )
    return service;
}
