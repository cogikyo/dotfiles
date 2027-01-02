import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { profile as agy } from "../agy/cli.ts";
import { posting } from "./forge.ts";
import { absent, brain, expand, firefox, home, located, screen, temp, tilde, within } from "./paths.ts";
import {
  argv,
  type Command,
  defined,
  feeders,
  finish,
  flags,
  type Handoffs,
  type Launch,
  launches,
  literalLaunches,
  literalPath,
  maxDepth,
  named,
  navigators,
  opaque,
  options,
  quote,
  redirection,
  remote,
  respaced,
  shells,
  type Spec,
  streamed,
  units,
  unseen,
  wrapped,
} from "./shell.ts";
import { runsFile, runsReason, service, spelled, surface } from "./surfaces.ts";

const unchecked = `the command nests substitutions, arithmetic, or inner shells more than ${maxDepth} levels deep, or contains arithmetic the guard cannot parse, so the guard cannot check every command; flatten it or split it into separate calls`;

function under(agent: string | undefined, group: string) {
  return agent === group || Boolean(agent?.startsWith(`${group}/`));
}

const publicWebVerifiers = new Set(["verify/source", "verify/decide"]);
const childPrefixes = ["build/", "verify/", "review/", "scout/"];
const noShell = new Set(["scout/web", "verify/browser"]);

export function confinedReads(agent: string | undefined) {
  return under(agent, "review") || under(agent, "scout") || under(agent, "verify");
}

export function publicWeb(agent: string | undefined) {
  return under(agent, "review") || under(agent, "scout") || publicWebVerifiers.has(agent ?? "");
}

export function childAgent(agent: string | undefined) {
  return agent !== undefined && childPrefixes.some((prefix) => agent.startsWith(prefix));
}

export function shellDenied(agent: string | undefined) {
  return agent !== undefined && noShell.has(agent);
}

export const owners = new Set(["collab"]);
const credentials = [
  /(?:^|[\s/=@<>:])\.claude(?:-[\w-]+)?\/\.credentials\.json(?![\w.-])/u,
  /(?:^|[\s/=@<>:])opencode[\w-]*\/(?:opencode\/)?auth\.json(?![\w.-])/u,
  /(?:^|[\s/=@<>:])opencode\/service(?:-[\w.-]+)?\.json(?![\w.-])/u,
];
const database = /(?:^|[\s/=@<>:])opencode[\w-]*\/(?:opencode\/)?opencode\.db(?:-wal|-shm)?$/u;
const credentialFiles = credentials.map((file) => new RegExp(`${file.source}$`, file.flags));
const credentialName = /^(?:service.*\.json|auth\.json|\.credentials\.json)$/u;
const databasePath = path.join(process.env.XDG_DATA_HOME || path.join(home, ".local/share"), "opencode/opencode.db");
const liveDatabase = new RegExp(
  String.raw`(?:${RegExp.escape(databasePath)}|(?:(?:(?:~|\$HOME|\})/|["'\x60]/?)\.local/share|\bXDG_DATA_HOME\}?)/opencode/opencode\.db)(?![\w.-])`,
  "u",
);
const secretTable =
  /(?:["'`[]?\w+["'`\]]?\s*\.\s*)?["'`[]?(?:credential|account|account_state|control_account|env_secret)\b["'`\]]?/u;
const secretSQL = new RegExp(
  String.raw`\b(?:select\b(?:(?!\bselect\b)[^;])*?\b(?:from|join)|delete\s+from|(?:insert|replace)\s+into|(?:alter|drop)\s+table(?:\s+if\s+exists)?)\s+${secretTable.source}|\bupdate\s+${secretTable.source}\s+set\b`,
  "iu",
);
const databaseCopy =
  /(?:^|[\s'"`])\.(?:dump|backup|clone|restore)\b(?!\s*\()|\bvacuum\s+into\b|\.(?:backup|iterdump)\s*\(/iu;
const fileCopy = new RegExp(
  String.raw`\b(?:shutil\.(?:copy(?:2|file)?|move)|copyFile(?:Sync)?)\s*\([^;\n]*${liveDatabase.source}`,
  "u",
);
const databaseHint =
  "you can read other tables directly; for another database or plain text, run a separate command without this file's path";
const wholeDatabase = `don't copy, dump, move or overwrite the OpenCode database; ${databaseHint}`;
const profile = /[\s/=@<>:'"(,`]\.(?:config\/)?mozilla(?:\/firefox(?![\w.-])|\/?(?![^\s'"),;`]))/u;
const profileReason =
  "Firefox profile folders (`~/.config/mozilla/firefox`, `~/.mozilla/firefox`) hold the user's cookies, saved logins, and site storage; agents must not read, copy, or archive them; browser checks go through `verify/browser`";
const agyPath = /(?:\.local\/state|XDG_STATE_HOME)\}?\/opencode\/gemini(?![\w.-])([^\s'"`;|&<>)]*)/gu;
const brainTail = `/${path.relative(agy, brain)}`;
const agyReason = `agy's profile \`${tilde(agy)}\` holds its bridge token, MCP config, hooks, and bridged results; agents must not read or write it`;
// Shell text matching is only a speed bump: a command can build the URL at run time.
const redeem = /reset_rate_limits|rate-limit-reset-credits[/.]*consume/iu;
export const redeemReason =
  "`reset_rate_limits` (Anthropic) and `rate-limit-reset-credits/consume` (OpenAI) redeem banked usage resets, which spends them for good; agents must never call them; the user redeems resets in the provider UI";

export function redeems(word: string) {
  const decoded = word.replace(/%([\da-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return redeem.test(decoded.replace(/['"\\]/gu, ""));
}

export function redeemRequest(action: string, resources: readonly string[], metadata?: Record<string, unknown>) {
  if (action === "webfetch") return resources.some((url) => redeems(url) || redeems(URL.parse(url)?.href ?? ""));
  if (action !== "shell") return false;
  const command = metadata?.command;
  return [...resources, ...(typeof command === "string" ? [command] : [])].some(redeems);
}

function agyArg(arg: string) {
  return [...arg.matchAll(agyPath)].some(
    ([, tail = ""]) => !within(tail, brainTail) || /(?:^|\/)\.\.(?:\/|$)/u.test(tail),
  );
}

export function credential(file: string) {
  if (database.test(file)) return "the OpenCode database holds credentials; use the shell to read other tables";
  return loginFile(file);
}

function loginFile(file: string) {
  const target = path.resolve(file);
  if (firefox.some((root) => within(target, root) || target === path.dirname(root))) return profileReason;
  if (within(target, agy) && !within(target, brain)) return agyReason;
  if (runsFile(target)) return runsReason;
  if (!credentialFiles.some((pattern) => pattern.test(file))) return undefined;
  return `\`${file}\` is a credential file; agents must not read it`;
}

function queriesSecrets(source: string) {
  const sql = source.replaceAll('\\"', '"').replace(/["'`]\s*(?:[+,]\s*)?["'`]/gu, " ");
  return /(?<!(?:!=|<>|\bnot\s+(?:like|glob))\s*["'])machine\.home-key/iu.test(source) || secretSQL.test(sql);
}

function pathCredentials(launched: Launch[], source: string) {
  const found = new Set<string>();
  let live = liveDatabase.test(source);
  const check = (file: string) => {
    let reason = loginFile(file);
    if (!reason && credentialName.test(path.basename(file))) {
      try {
        reason = loginFile(realpathSync(file));
      } catch {
        reason = undefined;
      }
    }
    if (reason) found.add(reason);
  };
  for (const {
    command: [name, ...words],
    dir: cwd,
    dirs,
  } of launched) {
    if (dirs === undefined) continue;
    if (argv(words).some((word) => liveDatabase.test(word) || literalPath(word, cwd) === databasePath)) {
      live = true;
      if (transfers.has(name)) found.add(wholeDatabase);
    }
    for (const dir of dirs) check(dir);
    for (const word of words) {
      const file = literalPath(word, "/");
      if (file === undefined) continue;
      const full = expand(word);
      if (path.isAbsolute(full)) check(file);
      else for (const base of dirs) check(path.resolve(base, full));
    }
  }
  if (live && launched.some(({ command: [name] }) => !textCommands.has(name))) {
    if (queriesSecrets(source))
      found.add(`don't query OpenCode login or secret tables or the machine key; ${databaseHint}`);
    if (databaseCopy.test(source) || fileCopy.test(source)) found.add(wholeDatabase);
  }
  return found;
}

const relocations =
  /\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG\w*)\b/u;
const globals = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--attr-source",
]);
const runners = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const rewrites = ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune"];
// Words after these are text, run on another host, or are read as a command of their own.
const quoters = new Set(["echo", "egrep", "eval", "fgrep", "grep", "print", "printf", "rg", "ssh"]);
const modifiers = new Set(["builtin", "command", "eval", "nocorrect", "noglob", "repeat", "time"]);
const executors: Record<string, Record<string, string>> = {
  git: { submodule: "foreach", bisect: "run" },
  gh: { codespace: "ssh", cs: "ssh", extension: "exec", extensions: "exec", ext: "exec" },
};
type PushSub = "push" | "send-pack";
type LongOpt = { readonly name: string; readonly kind: "required" | "optional" | "boolean" };
type PushSpec = {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly boolean: readonly string[];
  readonly positiveOnly?: readonly string[];
  readonly shortBoolean: string;
  readonly shortValued: string;
};
const pushSpecs: Record<PushSub, PushSpec> = {
  push: {
    required: ["repo", "recurse-submodules", "receive-pack", "exec", "push-option"],
    optional: ["force-with-lease", "signed"],
    boolean: [
      "verbose",
      "quiet",
      "all",
      "branches",
      "mirror",
      "delete",
      "tags",
      "dry-run",
      "porcelain",
      "force",
      "force-if-includes",
      "thin",
      "set-upstream",
      "progress",
      "prune",
      "verify",
      "follow-tags",
      "atomic",
    ],
    positiveOnly: ["ipv4", "ipv6"],
    shortBoolean: "vqdnfu46",
    shortValued: "o",
  },
  "send-pack": {
    required: ["receive-pack", "exec", "remote", "push-option"],
    optional: ["signed", "force-with-lease"],
    boolean: [
      "verbose",
      "quiet",
      "all",
      "dry-run",
      "mirror",
      "force",
      "progress",
      "thin",
      "atomic",
      "stateless-rpc",
      "stdin",
      "helper-status",
      "force-if-includes",
    ],
    shortBoolean: "vqnf",
    shortValued: "",
  },
};
const buildLongs = (spec: PushSpec): readonly LongOpt[] => {
  const negatable = [...spec.required, ...spec.optional, ...spec.boolean];
  return [
    ...spec.required.map((name) => ({ name, kind: "required" as const })),
    ...spec.optional.map((name) => ({ name, kind: "optional" as const })),
    ...spec.boolean.map((name) => ({ name, kind: "boolean" as const })),
    ...(spec.positiveOnly ?? []).map((name) => ({ name, kind: "boolean" as const })),
    ...negatable.map((name) => ({ name: `no-${name}`, kind: "boolean" as const })),
  ];
};
const pushLongs: Record<PushSub, readonly LongOpt[]> = {
  push: buildLongs(pushSpecs.push),
  "send-pack": buildLongs(pushSpecs["send-pack"]),
};
type Program = { long: string[]; short?: string };
const programs: Record<string, Program> = {
  "ls-remote": { long: ["--upload-pack", "--exec"] },
  fetch: { long: ["--upload-pack"] },
  "fetch-pack": { long: ["--upload-pack", "--exec"] },
  pull: { long: ["--upload-pack"] },
  clone: { long: ["--upload-pack"], short: "u" },
  push: { long: ["--receive-pack", "--exec"] },
  "send-pack": { long: ["--receive-pack", "--exec"] },
  archive: { long: ["--exec"] },
  rebase: { long: ["--exec"], short: "x" },
  grep: { long: ["--open-files-in-pager"], short: "O" },
};
const tools = new Set(["docker", "podman", "nerdctl", "kubectl", "npm", "pnpm", "yarn", "bun", "cargo", "brew"]);
const verbs = new Set(["exec", "run", "x", "dlx"]);
const systemd: Spec = {
  short: "HMCupE",
  long: [
    "host",
    "machine",
    "capsule",
    "unit",
    "property",
    "description",
    "slice",
    "expand-environment",
    "service-type",
    "uid",
    "gid",
    "nice",
    "working-directory",
    "root-directory",
    "setenv",
    "output",
    "json",
    "job-mode",
    "background",
    "path-property",
    "socket-property",
    "on-active",
    "on-boot",
    "on-startup",
    "on-unit-active",
    "on-unit-inactive",
    "on-calendar",
    "timer-property",
  ],
};
const copiers = new Set(["tee", "cp", "mv", "ln", "install"]);
const textCommands = new Set([
  redirection,
  "git",
  "cat",
  "tee",
  "echo",
  "print",
  "printf",
  "rg",
  "grep",
  "ls",
  "cd",
  "mkdir",
  "wc",
  "head",
  "tail",
  "sort",
  "date",
]);
const transfers = new Set([...copiers, redirection, "rsync", "scp", "tar", "dd", "cat", "truncate"]);
const nonliteral = /[$`*?[{]|^~/u;
const expansion = /[$`]/u;
const globbed = /[*?[{]|^~[^/]/u;
const entries = 20_000;
export const attended = [path.join(home, "LeadPier"), path.join(home, "trend")];
export const dotfiles = /^(?:[^/]+:\/?|(?:ssh|https):\/\/[^/]+\/)cogikyo\/dotfiles(?:\.git)?\/?$/iu;
export const plain = { path: /^\/[\w./@+-]*$/u, name: /^\w[\w./@+-]*$/u };
const carried = new Set(
  [
    "v q u f 4 6 verbose quiet progress porcelain thin verify set-upstream",
    "force force-with-lease force-if-includes ipv4 ipv6",
  ]
    .join(" ")
    .split(" "),
);
const dangerous =
  /^(?:core\.(?:fsmonitor|hookspath|sshcommand|editor|pager|askpass|gitproxy|worktree)|.+\.command|alias\..+|uploadpack\..+|credential\..*|diff\.external|diff\..+\.textconv|filter\..+|gpg\..+|sequence\.editor|protocol\..+|include(?:if)?\..+|pager\..+|merge\..+\.driver|remote\..+\.(?:uploadpack|receivepack|proxy))$/iu;
const harmless =
  /^(?:(?:user|author|committer)\.\w+|(?:commit|tag)\.gpgsign|init\.defaultbranch|color\..+|advice\..+)$/iu;
const gitPath = /(?:^|[/<>=])\.git(?:\/|$)/u;

type Read = true | ((args: string[]) => boolean);

const parts = (args: string[], valued: string[] = []) => {
  const switches: string[] = [];
  const operands: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [flag] = arg.split("=");
      switches.push(flag);
      if (!arg.includes("=") && valued.includes(flag)) index++;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") {
      operands.push(arg);
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const flag = `-${arg[at]}`;
      switches.push(flag);
      if (!valued.includes(flag)) continue;
      if (at === arg.length - 1) index++;
      break;
    }
  }
  return { switches, operands };
};

const abbreviates = (flag: string, names: string[]) =>
  flag.startsWith("--") && flag.length > 2 && names.some((name) => name.startsWith(flag));

const listing = (writes: string[], lists: string[], valued: string[]) => (args: string[]) => {
  const { switches, operands } = parts(args, valued);
  if (switches.some((flag) => writes.includes(flag) || abbreviates(flag, writes))) return false;
  return operands.length === 0 || switches.some((flag) => lists.includes(flag));
};

const first =
  (allowed: (string | undefined)[], valued: string[] = []) =>
  (args: string[]) =>
    allowed.includes(parts(args, valued).operands[0]);

const fetchValued = [
  "--depth",
  "--deepen",
  "--shallow-since",
  "--shallow-exclude",
  "--refmap",
  "-o",
  "--server-option",
  "-j",
  "--jobs",
  "--negotiation-tip",
  "--filter",
  "--upload-pack",
  "--submodule-prefix",
  "--recurse-submodules-default",
  "--origin",
  "--branch",
  "-b",
  "--reference",
  "--config",
  "-c",
  "--template",
  "--separate-git-dir",
];

const guarded = (args: string[], names: string[], shorts: string) =>
  !parts(args, fetchValued).switches.some(
    (flag) => abbreviates(flag, names) || (/^-\w$/u.test(flag) && shorts.includes(flag[1])),
  );

function inquiry(args: string[]) {
  const { switches, operands } = parts(args, ["-f", "--file", "--blob", "--type", "--default", "--comment"]);
  const writes = new Set([
    "--unset",
    "--unset-all",
    "--add",
    "--replace-all",
    "--rename-section",
    "--remove-section",
    "-e",
    "--edit",
  ]);
  if (switches.some((flag) => writes.has(flag) || abbreviates(flag, [...writes]))) return false;
  if (switches.some((flag) => flag.startsWith("--get") || flag === "--list" || flag === "-l")) return true;
  if (operands[0] === "get" || operands[0] === "list") return true;
  return operands.length === 1 && !["set", "unset", "rename-section", "remove-section", "edit"].includes(operands[0]);
}

const filters = ["--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--sort", "--format"];

const reads: Record<string, Read> = {
  status: true,
  log: true,
  show: true,
  diff: true,
  "diff-tree": true,
  "diff-files": true,
  "diff-index": true,
  "ls-files": true,
  "ls-tree": true,
  "ls-remote": true,
  "rev-parse": true,
  "rev-list": true,
  "merge-base": true,
  "merge-tree": true,
  describe: true,
  blame: true,
  annotate: true,
  grep: true,
  "cat-file": true,
  "for-each-ref": true,
  "show-ref": true,
  "show-branch": true,
  shortlog: true,
  whatchanged: true,
  "range-diff": true,
  "name-rev": true,
  "check-ignore": true,
  "check-attr": true,
  cherry: true,
  "count-objects": true,
  "verify-commit": true,
  "verify-tag": true,
  "format-patch": true,
  archive: true,
  clone: (args) =>
    guarded(args, ["--template", "--config", "--recurse-submodules", "--recursive", "--separate-git-dir"], "c"),
  version: true,
  help: true,
  var: true,
  fetch: (args) => {
    const risky = ["--refmap", "--recurse-submodules", "--update-head-ok", "--prune", "--prune-tags", "--force"];
    if (!guarded(args, risky, "uPpf")) return false;
    return parts(args, fetchValued)
      .operands.slice(1)
      .every((spec) => !spec.includes(":") && !spec.startsWith("+"));
  },
  tag: listing(
    [
      "-d",
      "--delete",
      "-a",
      "--annotate",
      "-s",
      "--sign",
      "-u",
      "--local-user",
      "-f",
      "--force",
      "-m",
      "--message",
      "-F",
      "--file",
      "-e",
      "--edit",
      "--create-reflog",
    ],
    ["-l", "--list", "-n", "-v", "--verify", "--contains", "--no-contains", "--points-at", "--merged", "--no-merged"],
    [...filters, "-u", "-m", "-F", "--local-user", "--message", "--file", "--cleanup"],
  ),
  branch: listing(
    [
      "-d",
      "-D",
      "--delete",
      "-m",
      "-M",
      "--move",
      "-c",
      "-C",
      "--copy",
      "-u",
      "--set-upstream-to",
      "--unset-upstream",
      "--edit-description",
      "-f",
      "--force",
      "-t",
      "--track",
      "--no-track",
      "--create-reflog",
      "--recurse-submodules",
    ],
    [
      "-l",
      "--list",
      "-a",
      "--all",
      "-r",
      "--remotes",
      "-v",
      "--verbose",
      "--contains",
      "--no-contains",
      "--merged",
      "--no-merged",
      "--points-at",
      "--show-current",
    ],
    [...filters, "-u", "--set-upstream-to"],
  ),
  config: inquiry,
  apply: (args) => {
    const { switches } = parts(args);
    return (
      !switches.includes("--apply") &&
      switches.some((flag) => ["--check", "--stat", "--numstat", "--summary"].includes(flag))
    );
  },
  "symbolic-ref": (args) => {
    const { switches, operands } = parts(args, ["-m"]);
    return operands.length === 1 && !switches.some((flag) => flag === "-d" || abbreviates(flag, ["--delete"]));
  },
  "hash-object": (args) => !parts(args, ["-t", "--path"]).switches.includes("-w"),
  stash: first(["list", "show"]),
  remote: first([undefined, "show", "get-url"]),
  worktree: first(["list"]),
  reflog: (args) => !["expire", "delete", "drop", "write"].includes(parts(args).operands[0]),
  submodule: first([undefined, "status", "summary"]),
  notes: first([undefined, "list", "show"], ["--ref"]),
};

function unresolved(name: string) {
  return name !== "[" && name !== "[[" && /[$`*?[]|\{[^}]*,/u.test(name);
}

function targets(args: string[]) {
  const end = args.indexOf("--");
  const flagged = end < 0 ? args : args.slice(0, end);
  const rest = end < 0 ? [] : args.slice(end + 1);
  return [...flagged.filter((arg) => arg === "-" || !arg.startsWith("-")), ...rest];
}

const trash = path.join(home, ".local/share/Trash");
const rebuildable = [
  "go-build",
  "uv",
  "pip",
  "src",
  "yay",
  "goimports",
  "gopls",
  "golangci-lint",
  "staticcheck",
  "ms-playwright",
];
const rooms: { dir: string; whole?: boolean; contents?: boolean }[] = [
  { dir: temp },
  { dir: "/tmp" },
  { dir: trash, contents: true },
  ...rebuildable.map((name) => ({ dir: path.join(home, ".cache", name), whole: true, contents: true })),
];
export const reach = `only named items in \`/tmp\` and \`${temp}\`, anything inside \`${tilde(trash)}\`, and these \`~/.cache\` folders: ${rebuildable.map((name) => `\`${name}\``).join(", ")}`;
const wild = /[*?[^#~]/u;

function disposable(real: string, contents: boolean) {
  const room = rooms.find(({ dir }) => within(real, dir));
  return room !== undefined && (real !== room.dir || Boolean(contents ? room.contents : room.whole));
}

function aimed(word: string, cwd: string | undefined) {
  if (/[$`{]|\.\.|^[~=]/u.test(word)) return undefined;
  if (path.isAbsolute(word)) return path.resolve(word);
  return cwd === undefined ? undefined : path.resolve(cwd, word);
}

function spread(word: string): string[] {
  if (word.split(",").length > 32) return ["$"];
  let words = [word];
  while (words.length <= 256) {
    const next = words.flatMap((item) => {
      const [, before, choices, after] = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/su.exec(item) ?? [];
      return choices === undefined ? [item] : choices.split(",").map((choice) => before + choice + after);
    });
    if (next.length === words.length) return words;
    words = next;
  }
  return ["$"];
}

function removable(word: string, cwd: string | undefined) {
  const target = aimed(word, cwd);
  if (target === undefined) return false;
  const { dir, base } = path.parse(target);
  if (wild.test(dir)) return false;
  if (/(?:^|\/)\.?$/u.test(word) && !lstatSync(target).isDirectory()) return false;
  const real = located(dir);
  return wild.test(base) ? disposable(real, true) : disposable(path.join(real, base), false);
}

function sweepable(word: string, cwd: string | undefined, contents: boolean) {
  if (wild.test(word)) return removable(word, cwd);
  const target = aimed(word, cwd);
  return target !== undefined && disposable(located(target), contents);
}

function fed(words: readonly string[]) {
  return words.some((word) => feeders.has(path.basename(word)));
}

function deletion({ command, dir, words = [], fed: piped }: Launch) {
  const [name, ...rest] = command;
  const args = argv(rest);
  if (name !== "rm" && (name !== "find" || !erases(args))) return true;
  if (piped || fed(words.slice(0, -command.length))) return false;
  try {
    if (name === "find") return sweep(args, dir);
    const files = targets(args).flatMap(spread);
    return files.length > 0 && files.every((file) => removable(file, dir));
  } catch {
    return false;
  }
}

function segments(args: string[], dir: string | undefined) {
  return args.flatMap((arg, at) => {
    if (!runners.has(arg)) return [];
    const base = arg === "-exec" || arg === "-ok" ? dir : undefined;
    return [{ words: args.slice(at + 1, finish(args, at)), base }];
  });
}

function confined({ words, base }: { words: string[]; base: string | undefined }): boolean {
  return words.every((word, at) => {
    const name = path.basename(word);
    const rest = words.slice(at + 1);
    if ((name === "rm" || name === "find") && fed(words.slice(0, at))) return false;
    if (name === "find") return deletion({ command: ["find", ...rest], dir: base });
    const files = name === "rm" ? targets(rest).flatMap(spread) : [];
    return files.every((file) => file === "{}" || removable(file, base));
  });
}

function unexecuted(args: string[]): string[] {
  const at = args.findIndex((arg) => runners.has(arg));
  return at < 0 ? args : [...args.slice(0, at), ...unexecuted(args.slice(finish(args, at) + 1))];
}

function findPaths(args: string[]) {
  let at = 0;
  while (at < args.length) {
    if (/^-[HLPO]/u.test(args[at])) at++;
    else if (args[at] === "-D") at += 2;
    else break;
  }
  if (args[at] === "--") at++;
  const roots: string[] = [];
  for (; at < args.length; at++) {
    const arg = args[at];
    if (arg === "(" || arg === "!" || (arg.startsWith("-") && arg !== "-" && !expansion.test(arg))) break;
    roots.push(arg);
  }
  return roots.length > 0 ? roots : ["."];
}

function erases(args: string[]) {
  return (
    args.some((arg) => /^-(?:delete$|\{|d.*[$`{])/u.test(arg)) ||
    segments(args, undefined).some(({ words }) => words.some((word) => path.basename(word) === "rm"))
  );
}

function sweep(args: string[], dir: string | undefined) {
  const own = unexecuted(args);
  if (own.some((arg) => /^-(?:[HL]|follow|files0-from)$/u.test(arg))) return false;
  if (!segments(args, dir).every(confined)) return false;
  const depths = own.flatMap((arg, at) => (arg === "-mindepth" ? [own[at + 1]] : []));
  const contents = depths.length > 0 && depths.every((depth) => /^[1-9]\d*$/u.test(depth));
  return findPaths(args)
    .flatMap(spread)
    .every((start) => sweepable(start, dir, contents));
}

function broadFind({ command, dir }: Launch) {
  if (command[0] !== "find") return false;
  const args = argv(command);
  const limit = args.findLastIndex((word, index) => word === "-maxdepth" && !swept(args, index));
  if (limit >= 0) {
    const depth = args[limit + 1];
    if (!/^\d+$/u.test(depth) || Number(depth) <= 2) return false;
  }
  return findPaths(args.slice(1)).some((root) => {
    const target = literalPath(root, dir);
    if (target === undefined) return false;
    try {
      const real = located(target);
      return real === "/" || real === temp;
    } catch {
      return false;
    }
  });
}

function collected([, ...args]: Command) {
  return options(args, 0, systemd).found.some(
    ({ flag, value }) =>
      flag === "G" ||
      flag === "collect" ||
      ((flag === "p" || flag === "property") && value?.startsWith("CollectMode=")),
  );
}

function text(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function stat(file: string) {
  try {
    return statSync(file);
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

function shared(gitdir: string) {
  const common = text(path.join(gitdir, "commondir"))?.trim();
  return common ? located(path.resolve(gitdir, common)) : gitdir;
}

function contained(gitdir: string) {
  if (!within(gitdir, temp)) return false;
  const base = shared(gitdir);
  if (!within(base, temp)) return false;
  const budget = { left: entries };
  if (![...new Set([gitdir, base])].every((dir) => unlinked(dir, budget))) return false;
  const objects = path.join(base, "objects");
  const alternates = text(path.join(objects, "info/alternates")) ?? "";
  for (const line of alternates.split("\n").map((entry) => entry.trim())) {
    if (line && !line.startsWith("#") && !within(located(path.resolve(objects, line)), temp)) return false;
  }
  const config = `${text(path.join(base, "config")) ?? ""}\n${text(path.join(gitdir, "config.worktree")) ?? ""}`;
  return !/^\s*(?:worktree\s*=|\[\s*include)/imu.test(config);
}

function unlinked(dir: string, budget: { left: number }): boolean {
  let children;
  try {
    children = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return children.every((child) => {
    if (--budget.left < 0 || child.isSymbolicLink()) return false;
    return !child.isDirectory() || unlinked(path.join(dir, child.name), budget);
  });
}

function repository(real: string) {
  for (let at = real; ; at = path.dirname(at)) {
    const link = stat(at)?.isFile() ? at : path.join(at, ".git");
    const info = stat(link);
    if (info?.isDirectory()) return located(link);
    if (info) {
      const pointer = /^gitdir: (.+)$/mu.exec(text(link) ?? "")?.[1].trim();
      return located(pointer === undefined ? link : path.resolve(path.dirname(link), pointer));
    }
    const beside = (name: string) => stat(path.join(at, name));
    if (beside("HEAD") && (beside("objects") ?? beside("commondir"))) return at;
    if (at === "/") return undefined;
  }
}

function scratch(dir: string) {
  const real = located(dir);
  if (!within(real, temp)) return false;
  const repo = repository(real);
  return repo === undefined || contained(repo);
}

type Invocation = { args: string[]; cwd: string | undefined; local: boolean };

export const sensitive = (rules: string) =>
  /\bsensitive repo/iu.test(rules.replace(/\bnot an? sensitive repo|\b(?:non|case|startup)-sensitive repo/giu, ""));

export function personal(dir: string) {
  const hidden = screen();
  if (attended.some((root) => within(dir, located(root))) || hidden(dir)) return false;
  const file = path.join(dir, "AGENTS.md");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return true;
  if (!info.isFile() || hidden(file)) return false;
  const rules = text(file);
  return rules !== undefined && !sensitive(rules);
}

export const cleanupRepo = (dir: string) => !within(dir, path.join(home, ".cache/src")) && personal(dir);

export function usesCleanup(place: string) {
  const real = located(place);
  if (!cleanupRepo(real) || scratch(real)) return false;
  const dir = repository(real);
  if (!dir) return true;
  const common = shared(dir);
  return (
    cleanupRepo(path.dirname(common)) &&
    (dir === common || cleanupRepo(path.dirname(text(`${dir}/gitdir`)?.trim() ?? real)))
  );
}

export function readsGit(args: string[]) {
  const { at } = locate(args, undefined);
  const read = Object.hasOwn(reads, args[at]) ? reads[args[at]] : undefined;
  return read === true || !!read?.(args.slice(at + 1));
}

export const createCopy =
  'Top-level Collab must use cleanup({ action: "create" }) with a named branch for a new worktree or rehearsal, or cleanup({ action: "attach" }) for an existing branch. Use git archive when you only need files from a commit.';

function copyProblem({ args, cwd, head, remote: elsewhere }: Reading) {
  if (!head || elsewhere) return;
  const { at, places } = locate(args, cwd);
  const [sub, ...rest] = args.slice(at);
  const add = sub === "worktree" && rest[0] === "add";
  let remove = sub === "worktree" && rest[0] === "remove";
  if (sub === "branch") {
    const { switches } = parts(rest, [...filters, "-u", "--set-upstream-to"]);
    if (switches.some((flag) => flag === "-r" || flag === "--remotes")) return;
    if (switches.includes("--delete-merged") && switches.at(-1) === "--dry-run") return;
    remove = switches.some(
      (flag) => flag === "-d" || flag === "-D" || abbreviates(flag, ["--delete", "--delete-merged"]),
    );
  }
  if (sub === "update-ref") {
    const { switches, operands } = parts(rest, ["-m"]);
    remove = operands[0]?.startsWith("refs/heads/") && (switches.includes("-d") || /^0{40}$/u.test(operands[1]));
  }
  if (!remove && !add) return;
  const target = places.at(-1) ?? cwd;
  if (target !== undefined && !usesCleanup(target)) return;
  return add
    ? createCopy
    : "Use `cleanup` as top-level Collab to remove local branches or linked checkouts after a verified restore.";
}

function locate(args: string[], cwd: string | undefined) {
  let dir = cwd;
  const dirs: (string | undefined)[] = [];
  const written: string[] = [];
  const configs: string[] = [];
  let at = 0;
  for (; at < args.length && args[at].startsWith("-"); at++) {
    const arg = args[at];
    const [flag, attached] = /^-[Cc]./u.test(arg) ? [arg.slice(0, 2), arg.slice(2)] : arg.split(/=(.*)/su);
    if (!globals.has(flag)) continue;
    const value = attached ?? args[++at];
    if (value === undefined) break;
    if (flag === "-c" || flag === "--config-env") configs.push(value.split("=")[0]);
    if (flag === "-C" || flag === "--git-dir" || flag === "--work-tree") written.push(value);
    const target = resolved(value, dir);
    if (flag === "-C") dir = target;
    if (flag === "--git-dir" || flag === "--work-tree") dirs.push(target);
  }
  return { at, dir, places: [dir, ...dirs], written, configs };
}

function resolved(place: string | undefined, dir: string | undefined) {
  if (place === undefined || expansion.test(place)) return undefined;
  const full = expand(place);
  return path.isAbsolute(full) ? full : dir && path.resolve(dir, full);
}

function created(sub: string, rest: string[], dir: string | undefined) {
  if (sub !== "clone" && sub !== "init") return [];
  const { operands } = parts(rest, fetchValued);
  const target = sub === "clone" ? (operands[1] ?? path.basename(operands[0] ?? "", ".git")) : operands[0];
  const separate = rest.flatMap((arg, at) => {
    const [flag, value] = arg.split(/=(.*)/su);
    return abbreviates(flag, ["--separate-git-dir"]) ? [value ?? rest[at + 1]] : [];
  });
  return [...(target === undefined ? [] : [target]), ...separate].map((place) => resolved(place, dir));
}

function git({ args, cwd, local }: Invocation) {
  const { at, dir, places, configs } = locate(args, cwd);
  const sub = args[at];
  if (sub === undefined) return undefined;
  const rest = args.slice(at + 1);
  const all = [...places, ...created(sub, rest, dir)];
  const settings =
    sub === "config" &&
    parts(rest).switches.some((flag) => ["--global", "--system", "--file", "-f", "--blob"].includes(flag));
  const trusted =
    local &&
    !settings &&
    configs.every((key) => harmless.test(key)) &&
    all.every((place) => place !== undefined && scratch(place));
  if (trusted) return undefined;
  const read: Read | undefined = Object.hasOwn(reads, sub) ? reads[sub] : undefined;
  if (readsGit(args)) return undefined;
  const label = read ? [sub, ...rest.slice(0, 1)].join(" ") : sub;
  return `children may not run \`git ${label}\` in a real repo; return the step to Collab`;
}

function tampers({ command: [name, ...args] }: Launch) {
  if (name === redirection) return nonliteral.test(args[0]) || gitPath.test(args[0]);
  if (copiers.has(name) && args.some((arg) => nonliteral.test(arg))) return true;
  if (name !== "git") return args.some((arg) => gitPath.test(arg));
  const at = locate(args, undefined).at;
  if (args[at] !== "config") return false;
  const rest = args.slice(at + 1);
  if (inquiry(rest)) return false;
  const { operands } = parts(rest, ["-f", "--file", "--blob", "--type", "--default", "--comment"]);
  const key = operands[0] === "set" || operands[0] === "unset" ? operands[1] : operands[0];
  return !harmless.test(key ?? "");
}

function inert([name, ...args]: readonly string[]) {
  if (!Object.hasOwn(executors, name)) return false;
  const [sub = "", ...rest] = name === "git" ? args.slice(locate(args, undefined).at) : args;
  return !rest.includes(executors[name][sub]);
}

function strays({ command }: Launch) {
  const words = argv(command);
  const [name, ...args] = words;
  if (quoters.has(name) || inert(words)) return false;
  const lead = args.findIndex((word) => !/^[-\d$]/u.test(word) && !modifiers.has(word));
  return args.some((word, at) => navigators.has(word) && (at === lead || args[at - 1] === "{"));
}

function option(args: string[], { long, short = "" }: Program) {
  for (const arg of args) {
    if (arg.startsWith("--")) {
      const [flag] = arg.split("=");
      if (abbreviates(flag, long)) return flag;
      continue;
    }
    if (!arg.startsWith("-")) continue;
    for (const char of arg.slice(1)) if (short.includes(char)) return `-${char}`;
  }
  return undefined;
}

function program({ args }: { args: string[] }) {
  const { at } = locate(args, undefined);
  if (args.slice(0, at).some((arg) => arg.startsWith("--exec-path=")))
    return "`git --exec-path=` makes Git run its helper programs from a chosen directory; agents may not pass it";
  const sub = args[at];
  if (sub === undefined || !Object.hasOwn(programs, sub)) return undefined;
  const flag = option(args.slice(at + 1), programs[sub]);
  return flag && `\`git ${sub}\` with \`${flag}\` makes Git run a chosen program; agents may not pass it`;
}

const matchers = new Set(["pgrep", "pkill"]);
const matcherValued = [
  "-d",
  "-g",
  "-G",
  "-O",
  "-p",
  "-P",
  "-s",
  "-t",
  "-u",
  "-U",
  "-F",
  "-r",
  "-q",
  "--delimiter",
  "--pgroup",
  "--group",
  "--older",
  "--parent",
  "--session",
  "--terminal",
  "--euid",
  "--uid",
  "--pidfile",
  "--runstates",
  "--queue",
  "--signal",
  "--ns",
  "--nslist",
  "--cgroup",
  "--env",
];

function signal(word: string | undefined) {
  const name = word
    ?.match(/^-(.+)$/u)?.[1]
    .toUpperCase()
    .replace(/^SIG/u, "");
  if (name === undefined) return false;
  return /^\d+$|^RTM(?:IN|AX)(?:[+-]\d+)?$/u.test(name) || Object.hasOwn(constants.signals, `SIG${name}`);
}

function grep(pattern: string, fold: boolean, lines: string[]) {
  // `pgrep` shows newlines in a command line as spaces and other control characters as `?`.
  const input = lines
    .join("\0")
    .replaceAll("\n", " ")
    .replace(/[^\P{Cc}\0]/gu, "?");
  const args = ["--null-data", "-Eq", ...(fold ? ["-i"] : []), "-e", pattern];
  return spawnSync("grep", args, { input, timeout: 1000 }).status;
}

function selfMatch(launch: Launch, run: Launch[], source: string, workdir: string) {
  const [name, ...args] = launch.command;
  if (!matchers.has(name)) return undefined;
  const words = argv(args);
  const sent = name === "pkill" ? words.findIndex(signal) : -1;
  if (sent >= 0) words.splice(sent, 1);
  const { switches, operands } = parts(words, matcherValued);
  const has = (short: string, long: string) => switches.some((flag) => flag === short || abbreviates(flag, [long]));
  if (!has("-f", "--full")) return undefined;
  if (has("-v", "--inverse"))
    return "`-v` selects every process the pattern misses, including this command's own shell";
  const [pattern = ""] = operands;
  const unread = "the guard can't read the pattern, so write one literal pattern in single quotes";
  if (operands.length !== 1 || /`|\$(?![|)]|$)/u.test(pattern)) return unread;
  const others = run
    .filter((other) => other !== launch)
    .map(({ command, words: whole = command }) => argv(whole.slice(-command.length)).join(" "));
  const status = grep(has("-x", "--exact") ? `^(${pattern})$` : pattern, has("-i", "--ignore-case"), [
    `/usr/bin/zsh +o nomatch -c ${source}`,
    `/usr/bin/bash -c cd -- ${quote(workdir)} && ${source}`,
    ...others,
  ]);
  if (status === 0)
    return "the pattern matches this command's own text or working directory, so it hits the shell running it";
  return status === 1 && ["'", '"'].some((mark) => source.includes(mark + pattern)) ? undefined : unread;
}

const caches = /^GO(?:MOD)?CACHE=/u;
const declarations = new Set(["export", "typeset", "declare", "local", "readonly"]);

function recaches({ command: [name, ...args], env = [] }: Launch) {
  if (env.some((word) => caches.test(word))) return true;
  if (name === "go" && env.some((word) => word.startsWith("XDG_CACHE_HOME="))) return true;
  const sets = declarations.has(name) || (name === "go" && args[0] === "env" && args.includes("-w"));
  return sets && args.some((word) => caches.test(word));
}

const counted = /^--?(?:test\.)?count(?:=|$)/u;
const narrowed = /^--?(?:test\.)?(?:run|bench|fuzz)(?:=|$)/u;
const wipes = /^--?testcache(?:=|$)/u;

function goflags(words: readonly string[]) {
  return words.flatMap((word) => (word.startsWith("GOFLAGS=") ? word.slice(8).split(/[\s'"]+/u) : []));
}

function uncached({ command: [name, ...args], env = [] }: Launch) {
  if (declarations.has(name)) return goflags(args).some((flag) => counted.test(flag));
  if (name !== "go") return false;
  const words = argv(args);
  const [verb, ...rest] = words.slice(/^--?C$/u.test(words[0]) ? 2 : /^--?C=/u.test(words[0]) ? 1 : 0);
  if (verb === "clean") return rest.some((word) => wipes.test(word));
  if (verb === "env") return rest.includes("-w") && goflags(rest).some((flag) => counted.test(flag));
  if (verb !== "test" || !rest.some((word) => /(?:^|\/)\.\.\.$/u.test(word))) return false;
  const set = [...rest, ...goflags(env)];
  return set.some((flag) => counted.test(flag)) && !set.some((flag) => narrowed.test(flag));
}

function dangers({ args }: { args: string[] }) {
  return args.flatMap((arg, at) => {
    const [flag, attached] = arg.split(/=(.*)/su);
    const short = /^-[A-Za-z0-9]*?c(.*)$/su.exec(arg)?.[1];
    const value = abbreviates(flag, ["--config", "--config-env"])
      ? (attached ?? args[at + 1])
      : short === undefined
        ? undefined
        : short || args[at + 1];
    const key = value?.split("=")[0];
    return key && dangerous.test(key)
      ? [`\`git -c ${key}\` sets a Git option that can run commands; agents may not pass it`]
      : [];
  });
}

const landing = new Set([
  "--ff-only",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--verify-signatures",
  "--no-stat",
  "--no-progress",
  "--no-edit",
]);
const recovery = new Set(["--abort", "--quit"]);
const mergeReason =
  "`git merge` may create a merge commit; rebase onto the target, then land with `git merge --ff-only <tip>`, or recover with `git merge --abort` or `--quit`";
const pullReason =
  "`git pull` merges or rebases as config decides; run `git fetch <remote>`, then rebase onto `<remote>/<branch>`";
const rebaseReason = "`git rebase -r` (`--rebase-merges`) recreates merge commits; rebase with `--no-rebase-merges`";

export type Landing = {
  dir?: string;
  tip: string;
  publish: boolean;
  kind?: "merge" | "cherry-pick" | "update-ref";
  shared?: boolean;
  stdin?: boolean;
};

function manualUpdate(sub: string, rest: string[], dir?: string): Landing | Landing[] | undefined {
  if (sub === "cherry-pick") {
    const { switches, operands } = parts(rest, [
      "-m",
      "--mainline",
      "-X",
      "--strategy-option",
      "--strategy",
      "--cleanup",
      "--empty",
    ]);
    if (!operands.length || switches.some((flag) => recovery.has(flag) || flag === "--continue" || flag === "--skip"))
      return;
    return operands.map((tip): Landing => ({ dir, tip, publish: false, kind: "cherry-pick" }));
  }
  if (sub === "update-ref") {
    const {
      switches,
      operands: [ref, tip = ""],
    } = parts(rest, ["-m"]);
    if (switches.includes("-d") || switches.includes("--delete")) return;
    if (switches.includes("--stdin"))
      return { dir, tip: "", publish: false, kind: "update-ref", shared: true, stdin: true };
    if (ref === "refs/heads/master" || ref === "master" || ref === "HEAD")
      return { dir, tip, publish: false, kind: "update-ref", shared: ref !== "HEAD" };
  }
}

function linear({ args, head, cwd }: Reading): string | Landing | Landing[] | undefined {
  if (!head) return undefined;
  const { at, dir, configs } = locate(args, cwd);
  const sub = args[at];
  const rest = args.slice(at + 1);
  if (sub === "pull") return pullReason;
  if (sub === "rebase") {
    const { switches } = parts(rest, ["-s", "-X", "-x", "-C"]);
    return switches.some((flag) => flag === "-r" || abbreviates(flag, ["--rebase-merges"])) ? rebaseReason : undefined;
  }
  if (sub !== "merge") return manualUpdate(sub, rest, dir);
  const { switches, operands } = parts(rest);
  if (operands.length === 0 && switches.length === 1 && recovery.has(switches[0])) return undefined;
  if (operands.length === 1 && switches.includes("--ff-only") && switches.every((flag) => landing.has(flag)))
    return { dir, tip: operands[0], publish: configs.includes("opencode.publish"), kind: "merge" };
  return mergeReason;
}

function rewrite(sub: string, args: string[]) {
  for (const arg of args) {
    const flag = arg.startsWith("--") ? arg.split("=")[0] : /^-[^-]*?([fd])/u.exec(arg)?.[1];
    if (flag && (!flag.startsWith("--") || abbreviates(flag, rewrites)))
      return `\`git ${sub}\` with \`${flag.startsWith("--") ? flag : `-${flag}`}\` rewrites or deletes remote history`;
  }
  const spec = args.find((arg) => arg.startsWith("+") || arg.startsWith(":"));
  return spec && `\`git ${sub}\` with the refspec \`${spec}\` rewrites or deletes remote history`;
}

function untagged(repo: string, names: string[]) {
  const tags = names.map((name) => name.replace(/^refs\/tags\//u, ""));
  const { status, stdout } = spawnSync("git", [`--git-dir=${repo}`, "tag", "--list", "--", ...tags], {
    encoding: "utf8",
    timeout: 3000,
  });
  return status === 0 && !stdout.trim();
}

function branched(refs: string[], repo: string | undefined) {
  const names: string[] = [];
  for (const ref of refs) {
    const [, src, dst = src] = /^\+?([^:]+)(?::([^:]+))?$/u.exec(ref) ?? [];
    const branch = dst?.replace(/^refs\/heads\//u, "");
    if (!branch || !plain.name.test(branch) || branch.startsWith("refs/")) return false;
    if (branch === dst) names.push(src, dst);
  }
  return names.length === 0 || repo === undefined || untagged(repo, names);
}

type Work = { place: string; root: string; repo: string | undefined };

function carded(parsed: ReturnType<typeof parsePush>, { place, repo }: Work) {
  if ("problem" in parsed) return false;
  const [dest = "", ...refs] = parsed.operands;
  return (
    plain.path.test(place) &&
    plain.name.test(dest) &&
    parsed.switches.every((flag) => carried.has(flag) || (flag.startsWith("no-") && flag !== "no-verify")) &&
    refs.length > 0 &&
    !refs.includes("tag") &&
    branched(refs, repo)
  );
}

export function workplace({ args, cwd }: Pick<Reading, "args" | "cwd">, roots = attended): Work | undefined {
  for (const place of locate(args, cwd).places) {
    if (place === undefined) continue;
    const real = located(place);
    const repo = repository(real);
    const spots = repo === undefined ? [real] : [real, repo, shared(repo)];
    const root = roots.find((dir) => spots.some((spot) => within(spot, located(dir))));
    if (root) return { place, root, repo };
  }
  return undefined;
}

function pushing({ args }: { args: string[] }): { sub: PushSub; rest: string[] } | undefined {
  const { at } = locate(args, undefined);
  const sub = args[at];
  return sub === "push" || sub === "send-pack" ? { sub, rest: args.slice(at + 1) } : undefined;
}

function relayed(args: string[]) {
  if (args[0] !== "for-each-repo") return undefined;
  let at = 1;
  while (/^--./u.test(args[at] ?? "")) at += /^--c[^=]*$/u.test(args[at]) ? 2 : 1;
  return args.slice(args[at] === "--" ? at + 1 : at);
}

function headPush(call: Reading) {
  return call.head ? pushing(call) : undefined;
}

type Hold = { reason: string; card?: true };

function hookWrite(call: Reading): Hold | undefined {
  const { at } = locate(call.args, call.cwd);
  if (!call.head || call.args[at] !== "config") return;
  const rest = call.args.slice(at + 1);
  if (inquiry(rest) || !rest.some((arg) => /^(?:core\.hooksPath$|hook\.)/iu.test(arg))) return;
  const wide = rest.some((flag) => abbreviates(flag, ["--global", "--system"]));
  if (wide || workplace(call, [path.join(home, "dotfiles")]))
    return { reason: "Changing Git hooks here could disable the public dotfiles privacy check." };
}

function skippedHook(parsed: ReturnType<typeof parsePush>) {
  if ("problem" in parsed) return;
  if (parsed.switches.includes("no-verify"))
    return "`git push --no-verify` skips the checks that run before a push. For dotfiles, that includes the privacy check.";
  const dest = parsed.operands[0] ?? parsed.repo;
  if (dotfiles.test(dest)) return "A direct push to the public dotfiles URL may skip the privacy check.";
}

function push(call: Reading): Hold | undefined {
  const target = pushing(call);
  if (!target) return undefined;
  const { sub, rest } = target;
  const forced = rewrite(sub, rest);
  if (!call.head && !call.hidden) return forced ? { reason: forced } : undefined;
  const parsed = parsePush(sub, rest);
  const reason = [forced, skippedHook(parsed)].filter(Boolean).join(". ");
  const held = reason ? { reason } : undefined;
  if (call.remote)
    return held ?? { reason: `\`git ${sub}\` runs on another host, where the guard cannot see the repo` };
  const work = workplace(call);
  if (!work) return held;
  if (carded(parsed, work))
    return {
      card: true,
      reason: `\`git ${sub}\` from ${work.place} needs the user's approval on a card; offer each branch as a \`push\` effect with the \`publish\` tool, which runs it once Cullyn approves`,
    };
  return held ?? { reason: `\`git ${sub}\` from ${work.place} needs approval for repos under ${work.root}` };
}

function unclear(call: Reading) {
  const target = pushing(call);
  if (call.remote || !target) return undefined;
  const { sub } = target;
  if (call.hidden)
    return `\`git ${sub}\` sits behind a wrapper, redirect, or helper path the guard does not parse; run it as plain \`git ${sub}\``;
  if (!call.head) return undefined;
  const { places, written, configs } = locate(call.args, call.cwd);
  if (configs.length > 0)
    return `\`git ${sub}\` with \`-c\` or \`--config-env\` can change what it pushes; run it without them`;
  if (!call.local || places.includes(undefined) || written.some((word) => globbed.test(word)))
    return `the guard cannot tell which repo \`git ${sub}\` runs in; run it on its own with \`workdir\` set to the repo, no \`GIT_*\` names, and no \`~\` or \`$\` in redirects`;
  if (workplace(call)) return undefined;
  const missing = places.find((place) => place !== undefined && !stat(place)?.isDirectory());
  return (
    missing &&
    `the guard cannot tell which repo \`git ${sub}\` runs in, because there is no folder at ${missing} yet; create it first, then push in a separate call`
  );
}

function expanded(call: Reading) {
  const target = headPush(call);
  if (!target) return [];
  return [...locate(call.args, undefined).written, ...target.rest].filter((word) => expansion.test(word));
}

function resolveLong(sub: PushSub, raw: string) {
  if (!raw) return undefined;
  const longs = pushLongs[sub];
  const exact = longs.find((opt) => opt.name === raw);
  if (exact) return exact;
  const matches = longs.filter((opt) => opt.name.startsWith(raw));
  return matches.length === 1 ? matches[0] : undefined;
}

function parseLong(sub: PushSub, arg: string, next: string | undefined) {
  const eq = arg.indexOf("=");
  const raw = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
  const opt = resolveLong(sub, raw);
  if (!opt || (opt.kind === "boolean" && eq >= 0)) {
    return { problem: `unrecognized or ambiguous option \`${arg}\` on \`git ${sub}\`` };
  }
  const consumesNext = eq < 0 && opt.kind === "required";
  const value = eq >= 0 ? arg.slice(eq + 1) : consumesNext ? next : undefined;
  if (consumesNext && value === undefined) {
    return { problem: `option \`${arg}\` on \`git ${sub}\` requires a value` };
  }
  return { consumesNext, name: opt.name, value };
}

function parseShort(sub: PushSub, arg: string) {
  const { shortBoolean, shortValued } = pushSpecs[sub];
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i];
    if (shortBoolean.includes(ch)) continue;
    if (shortValued.includes(ch)) return { consumesNext: i === arg.length - 1 };
    return undefined;
  }
  return { consumesNext: false };
}

function parsePush(sub: PushSub, rest: string[]) {
  const operands: string[] = [];
  const switches: string[] = [];
  let repo = "";
  let tags = false;
  for (let at = 0; at < rest.length; at++) {
    const arg = rest[at];
    if (arg === "--" || arg === "--end-of-options") {
      operands.push(...rest.slice(at + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      operands.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const long = parseLong(sub, arg, rest[at + 1]);
      if ("problem" in long) return { problem: long.problem };
      if (long.consumesNext) at++;
      switches.push(long.name);
      if (long.name === "repo") repo = long.value ?? "";
      else if (long.name === "no-repo") repo = "";
      else if (long.name === "tags") tags = true;
      else if (long.name === "no-tags") tags = false;
      continue;
    }
    const short = parseShort(sub, arg);
    if (!short) return { problem: `unrecognized option \`${arg}\` on \`git ${sub}\`` };
    switches.push(...arg.slice(1).split(""));
    if (short.consumesNext && ++at >= rest.length) {
      return { problem: `option \`${arg}\` on \`git ${sub}\` requires a value` };
    }
  }
  return { repo, tags, operands, switches };
}

function explicitPush(reading: Reading) {
  const target = headPush(reading);
  if (!target) return undefined;
  const { sub, rest } = target;
  const parsed = parsePush(sub, rest);
  if ("problem" in parsed) return parsed.problem;
  const { repo, tags, operands } = parsed;
  if (operands.length === 0) {
    return sub === "push" && repo && tags ? undefined : `specify both remote and branch/refspec on \`git ${sub}\``;
  }
  const [dest, ...refs] = operands;
  const hasRef = (refs.length > 0 && refs.every((ref) => ref.length > 0)) || (sub === "push" && tags);
  return dest.length > 0 && hasRef ? undefined : `specify both remote and branch/refspec on \`git ${sub}\``;
}

type Reading = Invocation & { head: boolean; hidden: boolean; remote?: true };

function readings(launched: Launch[], local: boolean, handoffs: Handoffs = false) {
  const calls: Reading[] = [];
  const removals: Launch[] = [];
  for (const { command, dir, words: whole, fed: piped } of launched) {
    const scripts = remote(command);
    if (scripts.length > 0) {
      for (const script of scripts)
        calls.push(
          ...readings(launches(script, undefined, {}, handoffs), false, handoffs).calls.map((call) => ({
            ...call,
            remote: true as const,
          })),
        );
      continue;
    }
    const [name, ...args] = command;
    if (name === "find") {
      for (const {
        words: [head, ...tail],
        base,
      } of segments(args, dir))
        if (head !== undefined)
          calls.push(...readings([{ command: [path.basename(head), ...tail], dir: base }], local, handoffs).calls);
      continue;
    }
    const words = argv(command);
    const origin = [...(whole?.slice(0, -command.length) ?? []), ...words];
    const subs = new Set<number>();
    let handed = false;
    const data = inert(words);
    const covered = ({ command: inner, words: from }: Launch, at: number) => {
      const { length } = argv(inner);
      return from === whole && length < words.length && length >= words.length - at;
    };
    const buried = (at: number) =>
      !data &&
      at > Math.max(0, ...subs) &&
      !words.slice(0, at).some((word) => quoters.has(word)) &&
      !launched.some((other) => covered(other, at));
    words.forEach((word, at) => {
      const base = path.basename(word);
      if (!handed && (base === "ssh" || base === "eval" || shells.has(base)) && buried(at)) {
        handed = true;
        const script = words.slice(at).map(quote).join(" ");
        for (const call of readings(launches(script, undefined, {}, "unseen"), false, "unseen").calls)
          if (pushing(call) && (call.head || call.hidden)) calls.push({ ...call, head: false, hidden: true });
      }
      const helper = /^git-([\w-]+)$/u.exec(base)?.[1];
      if (base === "git" || helper) {
        const rest = helper ? [helper, ...words.slice(at + 1)] : words.slice(at + 1);
        const sub = locate(rest, undefined).at;
        const seen = at === 0 && name === "git" ? args[locate(args, undefined).at] : undefined;
        const runs = !helper || word.includes("/git-core/");
        const relay = relayed(rest.slice(sub));
        const deep = at > 0 && runs && pushing({ args: relay ?? rest }) !== undefined && buried(at);
        const hidden = at === 0 ? rest[sub] !== seen : deep;
        if (!helper) subs.add(at + 1 + sub);
        calls.push({ args: rest, cwd: dir, local, head: at === 0, hidden });
        if (relay && (at === 0 || deep)) calls.push({ args: relay, cwd: undefined, local, head: false, hidden: true });
      } else if (base === "find") {
        removals.push({ command: ["find", ...words.slice(at + 1)], dir, words: origin, fed: piped });
      } else if (base === "rm" && !subs.has(at) && !swept(words, at) && !exempt(words, at))
        removals.push({ command: ["rm", ...words.slice(at + 1)], dir, words: origin, fed: piped });
    });
  }
  return { calls, removals };
}

function swept(words: string[], at: number) {
  for (let index = at - 1; index >= 0 && words[index] !== ";" && words[index] !== "+"; index--)
    if (runners.has(words[index])) return words.slice(0, index).some((word) => path.basename(word) === "find");
  return false;
}

function exempt(words: string[], at: number) {
  return (
    tools.has(path.basename(words[0])) &&
    words.slice(1, at).every((word) => /^[a-z][a-z-]*$/u.test(word) && !verbs.has(word))
  );
}

export function inspect(source: string, agent: string | undefined, workdir: string) {
  const owner = owners.has(agent ?? "");
  const launched = launches(source, workdir, {}, !owner);
  const commands = launched.map(({ command }) => command);
  const spaced = respaced(source, workdir, {}, !owner);
  const trust = !relocations.test(source) && !launched.some(tampers);
  const primary = readings(launched, trust);
  const respace = readings(spaced, trust);
  const calls = [...primary.calls, ...respace.calls];
  const searches = [primary, respace].map(({ calls }) =>
    owner ? calls.map((call) => (call.head ? call : { ...call, hidden: false })) : calls,
  );
  if (owner)
    for (const read of [launches, respaced])
      searches.push(readings(read(source, workdir, {}, "unseen"), trust && !launched.some(strays), "unseen").calls);
  const found = new Set<string>();
  const soft = new Map<string, string>();
  const raise = (reason: string, line: string) => {
    found.add(reason);
    soft.set(reason, line);
  };
  if (commands.some((command) => command[0] === "systemd-run" && !collected(command))) {
    found.add(
      "systemd-run must pass `--collect` (`-G`), since a failed unit otherwise stays loaded and hyprd health reports it; when a test needs the failed unit to stay, pass `-p CollectMode=inactive` instead",
    );
  }
  if (
    commands.some(
      (command) => command[0] === "systemd-run" && units(command).some((unit) => unit.startsWith("cogikyo-")),
    )
  ) {
    found.add(
      "agent shells may not start `cogikyo-*` systemd units, since those names carry voice-loop rights on cogikyo's bus; Cullyn starts them from his key or terminal instead",
    );
  }
  if ([source, ...[...launched, ...spaced].flatMap(({ command }) => command)].some(redeems)) found.add(redeemReason);
  for (const launch of [...launched, ...spaced, ...literalLaunches(spelled(source), workdir, !owner)]) {
    const reason = surface(launch);
    if (reason === service) raise(reason, "it can start, stop or change units that carry your approvals");
    else if (reason) found.add(reason);
  }
  const post = posting(source, [...launched, ...spaced]);
  if (post) found.add(post);
  if (commands.some(([name]) => name === "grok"))
    found.add("grok is disabled in the shell; use the `x` tool for X search");
  const own = [launched, spaced]
    .values()
    .flatMap((run) => run.values().map((launch) => selfMatch(launch, run, source, workdir)))
    .find((why) => why !== undefined);
  if (own) {
    raise(
      `\`pgrep -f\`/\`pkill -f\` could hang or kill its own command: ${own}; match only the target by bracketing one letter of each alternative (\`pgrep -f '[s]tream.sh'\`), and don't name the target anywhere else in the same command, so start it in a separate call; or use \`ps -C git -o pid,args\` for exact names, \`tail --pid=$pid -f /dev/null\` to wait on a PID, or a background shell call`,
      "its `-f` pattern can match more than its target, even this command",
    );
  }
  if ([...launched, ...spaced].some(recaches)) {
    found.add(
      "Go's build and module caches are already set and writable, so leave `GOCACHE` and `GOMODCACHE` as they are and don't move them through `XDG_CACHE_HOME`; a per-task cache makes every build start cold",
    );
  }
  if ([...launched, ...spaced].some(uncached)) {
    found.add(
      "`-count` (also through `GOFLAGS`) and `go clean -testcache` turn off Go's test cache, so a `...` pattern reruns every package; drop them to test only what changed, or force one test with `-run <Test>` or one package by naming it without `...`",
    );
  }
  if (commands.some(([name, ...args]) => (name === "opencode" || name === "opencode-v2") && args.includes("api"))) {
    found.add(
      "agents must not call the OpenCode server API; `opencode api` is disabled in the shell; to open a session, load `spinoff` and call `tools.opencode.session_create` through `execute`, and to assign, change, or clear a session role, call `tools.opencode.session_role`",
    );
  }
  const args = commands.flatMap(([, ...rest]) => rest);
  for (const secret of args.flatMap((arg) => credentials.map((file) => file.exec(arg)?.[0])).filter(Boolean)) {
    found.add(`\`${secret?.replace(/^[\s/=@<>:]/u, "")}\` is a credential file; agents must not read it`);
  }
  if (args.some((arg) => profile.test(arg))) found.add(profileReason);
  if (args.some(agyArg)) found.add(agyReason);
  for (const problem of calls.map(program)) if (problem) found.add(problem);
  for (const problem of calls.map(copyProblem)) if (problem) found.add(problem);
  if (commands.includes(opaque)) found.add(unchecked);
  const blind = commands.includes(unseen) || /\bTRAP[A-Z]+\s*\(\s*\)|\bfunction\s+TRAP[A-Z]/u.test(source);
  if (blind && !owner) {
    found.add(
      "the command hands another program or a deferred builtin a script whose body or execution context the guard cannot recover literally, or passes shell options the guard does not parse, so the guard cannot check its git or `rm` calls; pass a literal script body or run the commands directly",
    );
  }
  if (commands.includes(streamed)) {
    found.add(
      "a shell here reads its script from stdin, a pipe, or a device the guard cannot see; pass the script with `-c` or a heredoc instead",
    );
  }
  const strict = launches(source, workdir, {}, "unseen", {
    home: /\bHOME\b/u.test(source.replace(/\$HOME\b|\$\{HOME\}/gu, "")) ? undefined : home,
  });
  const adrift = strict.some(
    ({ command: [name, ...rest], command }) =>
      command === defined || name === "function" || (name === "alias" && rest.some((arg) => arg.includes("="))),
  );
  const placed = adrift ? strict.map((launch) => ({ ...launch, dir: undefined })) : strict;
  if (![...placed, ...readings(placed, trust).removals].every(deletion)) {
    raise(
      `\`rm\`, \`find -delete\`, and \`find -exec rm\` reach ${reach}; write each path plainly: literal, from \`~/\` or \`$HOME/\`, or through a variable assigned earlier in the command, absolute or relative to a known directory (\`workdir\`, or \`cd <dir> &&\`, but not in a command that defines a function or alias), without \`..\`, a quoted \`~\`, \`(…)\` patterns or links that lead elsewhere; a trailing slash needs a real folder, \`find\` can't use \`-H\`, \`-L\`, \`-follow\` or \`-files0-from\`, and \`xargs\` or \`fd\` can't run a delete; leave uncertain files where they are, and use \`trash -- <path>\` only for other permitted deletions`,
      `it deletes for good, and not clearly inside temp files, caches or Trash`,
    );
  }
  if ([...launched, ...spaced].some(broadFind)) {
    found.add(
      `\`find\` from \`/\` or \`${temp}\` requires \`-maxdepth 2\` or less. For a deeper search, use the path you were given, your repo, your task folder or a narrower system folder. For renders, have Collab send the check to \`verify/browser\`.`,
    );
  }
  const dynamic = launched.filter(({ command: [name] }) => unresolved(name));
  const names = [...new Set(dynamic.filter(({ guess }) => !guess).map(({ command: [name] }) => `\`${name}\``))];
  if (names.length > 0) {
    found.add(
      `the guard saw ${names.join(", ")} in command position with runtime expansion, though this can flag an argument or condition; write command names literally, split compound \`[[\` tests into separate \`test\` commands, or pass arguments directly instead of a shell array`,
    );
  }
  for (const { command, guess } of dynamic) {
    if (!guess) continue;
    found.add(
      `\`${command[0]}\` may be the command name, expanded at run time, because the guard cannot tell whether \`${guess.flag}\` in \`${guess.wrapper} ${guess.flag}\` takes a value; end the wrapper options with \`--\` before the command, write a value as \`--option=value\`, or drop \`${guess.flag}\`, so the guard can find the command`,
    );
  }
  for (const reason of pathCredentials(literalLaunches(source, workdir, !owner), source)) found.add(reason);
  for (const problem of calls.flatMap(dangers)) found.add(problem);
  const merges: Landing[] = [];
  for (const result of calls.flatMap(linear)) {
    if (typeof result === "string") found.add(result);
    else if (result) merges.push(result);
  }
  const pushes = searches.flat();
  let ask: string | undefined;
  for (const call of pushes) {
    const hold = push(call) ?? hookWrite(call);
    ask ??= hold?.reason;
    const problem =
      (!owner && call.head && git(call)) || unclear(call) || ((owner ? hold?.card : !call.head) && hold?.reason);
    if (problem) found.add(problem);
  }
  if (searches.some((search) => search.filter(headPush).length > 1)) found.add("push one repository per command");
  for (const problem of pushes.map(explicitPush)) if (problem) found.add(problem);
  const expansions = [...new Set(pushes.flatMap(expanded))];
  if (expansions.length > 0) {
    found.add(
      `the \`git push\` repo path or argument ${expansions.map((word) => `\`${word}\``).join(", ")} is expanded at run time; write it literally, or through a variable assigned earlier in the command, so the guard can check the push`,
    );
  }
  return {
    problems: [...found],
    soft,
    merges,
    push: found.size > 0 ? undefined : ask,
    commits: calls
      .filter(({ head, args: words }) => head && words[locate(words, undefined).at] === "commit")
      .map(({ cwd }) => cwd),
  };
}
