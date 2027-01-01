import type { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Effect, Schema, Stream } from "effect";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { home } from "../guard/paths.ts";
import { readsGit } from "../guard/policy.ts";
import {
  argv,
  type Launch,
  launches,
  literalLaunches,
  literalPath,
  navigators,
  redirection,
  respaced,
} from "../guard/shell.ts";
import { paths as targets } from "../sessions/reach.ts";
import type { members } from "./state.ts";

const Shell = Schema.Struct({ command: Schema.String, workdir: Schema.optionalKey(Schema.String) });
const Background = Schema.Struct({ status: Schema.Literal("running"), shellID: Schema.String });
const Created = Schema.Struct({ directory: Schema.String });
const Checkout = Schema.Struct({ action: Schema.Literals(["create", "attach"]), checkout: Schema.String });
const Files = Schema.Array(Schema.Struct({ file: Schema.String }));
const Stored = Schema.Union([Schema.String, Schema.Struct({ dir: Schema.String })]);
const text = (paths: string[]) => JSON.stringify(paths.slice(0, 5)).slice(0, 600);
const hash = (dir: string) => createHash("sha256").update(dir).digest("hex");
const key = (root: string, dir: string) => `task/${root}/${hash(dir)}`;
const resource = (value: string) =>
  path.normalize(value).match(/^(?:\/.*?\/\.worktrees\/[^/]+|\/tmp\/opencode\/[^/]+)/u)?.[0];

function changed(tool: string, files: unknown) {
  if (!["edit", "write", "patch"].includes(tool) || !Schema.is(Files)(files)) return [];
  return files.map(({ file }) => file);
}

function present(dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
}

const owner = Effect.fn("done.owner")(function* (ctx: Plugin.Context, sessionID: Session.ID) {
  let session = yield* ctx.session.get({ sessionID });
  const base = session.location.directory;
  while (session.parentID) session = yield* ctx.session.get({ sessionID: session.parentID });
  return { base, root: session.id };
});

type Call = { messageID: string; callID: string };
const callKey = ({ messageID, callID }: Call) => `${messageID} ${callID}`;

function record(
  ctx: Plugin.Context,
  sessionID: Session.ID,
  paths: string[],
  { at = Date.now(), running, visits }: { at?: number; running?: Call; visits?: Set<string> } = {},
) {
  if (!visits?.size && !paths.some((value) => value.includes(".worktrees/") || value.includes("/tmp/opencode/")))
    return Effect.void;
  return Effect.gen(function* () {
    const { root, base } = yield* owner(ctx, sessionID);
    const dirs = new Set(paths.map((value) => resource(path.resolve(base, value))));
    for (const dir of visits ? dirs.union(visits) : dirs) {
      if (!dir) continue;
      const id = key(root, dir);
      if (running) {
        const active = `${id}/${hash(callKey(running))}`;
        if (at) yield* ctx.storage.set(active, { dir, at, session: sessionID, ...running, read: !dirs.has(dir) });
        else yield* ctx.storage.remove(active);
        continue;
      }
      if (!present(dir)) continue;
      if (dir.includes("/.worktrees/")) yield* ctx.storage.set(id, { dir, at, session: sessionID });
      else if ((yield* ctx.storage.get(id)) !== dir) yield* ctx.storage.set(id, dir);
    }
  }).pipe(Effect.ignoreCause({ log: "Warn", message: "done: could not record touched paths" }));
}

const reads = new Set(
  "cat head tail wc grep ls pwd stat du diff cmp readlink realpath cd pushd popd echo printf".split(" "),
);
const gitWrites = new Set(["archive", "clone", "fetch", "format-patch", "--output"]);
const config = path.join(home, "dotfiles/config/opencode");
const landing = new Set(["landed.sh", "check-landed.sh"].map((name) => `${config}/skills/git/worktrees/${name}`));

function script(word: string | undefined, dir: string | undefined) {
  return word?.includes("/") && !word.split("/").includes("..") ? (literalPath(word, dir) ?? "") : "";
}

function visit(name: string, args: string[], dir: string | undefined) {
  if (name === "git") return readsGit(args) && !args.some((arg) => gitWrites.has(arg) || arg.startsWith("--output="));
  if (reads.has(name)) return true;
  const words = argv(args);
  switch (name) {
    case "bash":
      return landing.has(script(words[0], dir));
    case "bun":
      return (
        script(words[0], dir) === `${config}/plugins/cleanup/cli.ts` &&
        ["daily", "review", "inspect"].includes(words[1])
      );
    case "rg":
      return !words.some((word) => /^--pre(?:=|$)/u.test(word));
    case "less":
      return words.every((word) => !/^[-+]/u.test(word) || /^-[FNRSiX]+$/u.test(word));
    case "file":
      return words.every((word) => !word.startsWith("-") || /^-[bEiLr]+$/u.test(word));
    case "nl":
      return words.every((word) => !word.startsWith("-") || /^-(?:b[ant]|[vw]\d+|n(?:ln|rn|rz)|s.*|-)$/u.test(word));
    case "cut":
      return words.every((word) => !word.startsWith("-") || /^-(?:[bcf][\d,-]*|d.?|s|z|-)$/u.test(word));
    case "tr":
      return words.length <= 4 && words.every((word) => !word.startsWith("-") || /^-(?:[cCdst]+|-)?$/u.test(word));
    case "sha256sum":
      return words.every((word) => !word.startsWith("-") || /^-(?:[bctz]+|-)?$/u.test(word));
    case "date":
      return words.every((word) => /^(?:\+.*|-u|-R|-I(?:s|seconds|date)?|--utc)$/u.test(word));
    case "test":
    case "[":
    case "[[":
      return words.length <= (name === "test" ? 3 : 4);
    case "for":
      return /^[a-zA-Z_]\w*$/u.test(words[0]) && (words.length === 1 || words[1] === "in");
    case "done":
    case "fi":
    case "true":
    case "false":
      return !words.length;
    case "sed":
      return (
        words[0] === "-n" &&
        /^(?:\d+(?:,(?:\d+|\$))?|\$)p$/u.test(words[1]) &&
        words.slice(2).every((word) => /^[\w./~]/u.test(word))
      );
    case "sort":
      return words.every((word) => /^(?:[\w./~]|-[bdfghinruMVz]+$|-k\d+(?:,\d+)?$)/u.test(word));
    default:
      return false;
  }
}

function note(visits: Set<string>, value: string) {
  const dir = resource(value);
  if (dir?.includes("/.worktrees/")) visits.add(dir);
}

function checkouts(command: string, workdir: string, runs: Launch[], visits: Set<string>) {
  const dirs = new Set([workdir]);
  if (runs.some(({ command: [name] }) => navigators.has(name))) {
    const literal = literalLaunches(command, workdir, true);
    for (const dir of literal.find((run) => run.dirs)?.dirs ?? []) dirs.add(dir);
  }
  const names = new Set(command.match(/(?<![\w./~-])[\w./~-]*\.worktrees\/[\w.-]+/gu));
  for (const run of runs) {
    if (run.dir) dirs.add(run.dir);
    for (const word of run.words ?? run.command) if (/(?:\.worktrees|\.\.)\//u.test(word)) names.add(word);
  }
  for (const dir of dirs) note(visits, dir);
  for (const name of names) {
    if (path.isAbsolute(name)) note(visits, name);
    else for (const dir of dirs) note(visits, literalPath(name, dir) ?? path.resolve(dir, name));
  }
}

function inspection({ command: [name, ...args], words, env, dir }: Launch) {
  if (!name) return !!env;
  const executable = words?.at(-args.length - 1);
  if (landing.has(script(executable, dir))) return true;
  if (executable && ![name, `/usr/bin/${name}`, `/bin/${name}`].includes(executable)) return false;
  return visit(name, args, dir);
}

function mentioned(command: string, workdir: string, visits: Set<string>) {
  const paths = workdir.startsWith("/tmp/opencode/") && !workdir.includes("/.worktrees/") ? [workdir] : [];
  if (!command.includes(".worktrees/") && !workdir.includes(".worktrees/")) return paths;
  const runs = launches(command, workdir);
  runs.push(...respaced(command, workdir));
  checkouts(command, workdir, runs, visits);
  let uncertain = /<>|>\||(?<![&<>|])&(?![&>])/u.test(command);
  for (const run of runs) {
    const [name, word] = run.command;
    if (name === redirection) {
      const target = literalPath(word, run.dir);
      if (!target || !path.isAbsolute(word)) uncertain = true;
      if (target?.includes("/.worktrees/")) paths.push(target);
    } else if (!inspection(run)) uncertain = true;
  }
  if (uncertain) paths.push(...visits);
  return paths;
}

function writes(input: Record<string, unknown>, directory: string, visits = new Set<string>()) {
  if (typeof input.CommandLine === "string") {
    const cwd = typeof input.Cwd === "string" ? path.resolve(directory, input.Cwd) : directory;
    const paths = mentioned(input.CommandLine, cwd, visits);
    return input.IsDaemon === true ? [...paths, ...visits] : paths;
  }
  if (Schema.is(Shell)(input)) return mentioned(input.command, path.resolve(directory, input.workdir ?? "."), visits);
  const file = input.path ?? input.Path ?? input.filePath;
  if (typeof file === "string") note(visits, path.resolve(directory, file));
  return edits(input, directory);
}

function edits(input: Record<string, unknown>, directory: string) {
  if (typeof input.Path === "string" && ("Content" in input || "Replacement" in input || "Edits" in input))
    return [path.resolve(directory, input.Path)];
  if (typeof input.patchText === "string")
    return [...targets({ name: "patch", input: JSON.stringify(input), directory })];
  if (typeof input.path === "string" && ("content" in input || "oldString" in input)) return [input.path];
  return [];
}

const native = (input: Record<string, unknown>) =>
  "CommandLine" in input ? "command" : "Path" in input ? "file" : undefined;
type Pending = { paths: string[]; visits: Set<string>; native: ReturnType<typeof native> };

function finished(call: Pending, content: readonly Tool.Content[]) {
  if (
    call.native === "command" &&
    content?.some(
      (part) =>
        part.type === "text" &&
        /Tool is running as a background task|Still running when this step closed/u.test(part.text),
    )
  )
    return [...call.paths, ...call.visits];
  return call.paths;
}

export const track = Effect.fn("done.track")(function* (ctx: Plugin.Context) {
  const pending = new Map<string, Pending>();
  const shells = new Map<string, Effect.Effect<void> | undefined>();
  const settle = (metadata: unknown, clear: Effect.Effect<void>) => {
    if (!Schema.is(Background)(metadata) || !shells.has(metadata.shellID)) return clear;
    shells.set(metadata.shellID, clear);
    return Effect.void;
  };
  yield* ctx.event
    .subscribe({
      types: ["session.tool.called", "session.tool.success", "session.tool.failed", "shell.created", "shell.exited"],
    })
    .pipe(
      Stream.filter(
        ({ location }) =>
          !location ||
          (location.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID),
      ),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "shell.created") {
            shells.set(event.data.info.id, undefined);
            return;
          }
          if (event.type === "shell.exited") {
            const clear = shells.get(event.data.id);
            shells.delete(event.data.id);
            if (clear) yield* clear;
            return;
          }
          const { sessionID, assistantMessageID, id } = event.data;
          const running = { messageID: assistantMessageID, callID: id };
          const token = callKey(running);
          if (event.type === "session.tool.called") {
            const { input } = event.data;
            const visits = new Set<string>();
            const paths = writes(input, event.location?.directory ?? ctx.location.directory, visits);
            if (!visits.size && !paths.some((entry) => entry.includes(".worktrees/"))) return;
            pending.set(token, { paths, visits, native: native(input) });
            yield* record(ctx, sessionID, paths, { at: event.created, running, visits });
          } else {
            const call = pending.get(token);
            if (!call) return;
            pending.delete(token);
            if (call.native && event.type === "session.tool.success")
              yield* record(ctx, sessionID, finished(call, event.data.content));
            const clear = record(ctx, sessionID, call.paths, { at: 0, running, visits: call.visits });
            yield* settle(event.type === "session.tool.success" && event.data.metadata, clear);
          }
        }).pipe(Effect.catchCause(() => Effect.logWarning("done: could not track tool event", { id: event.id }))),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  yield* ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed") return Effect.void;
    if (event.tool === "cleanup" && Schema.is(Checkout)(event.input))
      return record(ctx, event.sessionID, [event.input.checkout]);
    const { sessionID, tool, input, result } = event;
    if (tool === "opencode_worktree_create" && Schema.is(Created)(result.output))
      return record(ctx, sessionID, [result.output.directory]);
    if (tool === "shell" && Schema.is(Shell)(input))
      return record(ctx, sessionID, writes(input, ctx.location.directory));
    return record(ctx, sessionID, changed(tool, result.metadata?.files));
  });
});

function locations(tree: ReturnType<typeof members>) {
  const found = new Set<string>();
  for (const { directory, cwd } of tree) {
    for (const location of [directory, cwd]) {
      const dir = location && resource(location);
      if (dir && present(dir)) found.add(dir);
    }
  }
  return found;
}

export const resources = Effect.fn("done.resources")(function* (
  ctx: Plugin.Context,
  root: string,
  tree: ReturnType<typeof members>,
) {
  const prefix = `task/${root}/`;
  const left = locations(tree);
  let after: string | undefined;
  do {
    const page = yield* ctx.storage.scan({ prefix, limit: 32, after });
    for (const { key: id, value } of page.entries) {
      if (!Schema.is(Stored)(value)) continue;
      const dir = typeof value === "string" ? value : value.dir;
      if (id !== key(root, dir)) continue;
      if (present(dir)) left.add(dir);
      else yield* ctx.storage.remove(id);
    }
    after = page.next;
  } while (after);
  if (left.size)
    return `This session used these worktrees or scratch folders, and they still exist: ${text([...left])}${left.size > 5 ? " and more" : ""}. Mention only any limit the card left out; otherwise end chat in one line.`;
});
