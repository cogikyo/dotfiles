import type { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import { Effect, Schema, Stream } from "effect";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { readsGit } from "../guard/policy.ts";
import { launches, literalLaunches, literalPath, redirection } from "../guard/shell.ts";
import { paths as targets } from "../sessions/reach.ts";
import type { members } from "./state.ts";

const Shell = Schema.Struct({ command: Schema.String, workdir: Schema.optionalKey(Schema.String) });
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
  { at = Date.now(), running }: { at?: number; running?: Call } = {},
) {
  if (!paths.some((value) => value.includes(".worktrees/") || value.includes("/tmp/opencode/"))) return Effect.void;
  return Effect.gen(function* () {
    const { root, base } = yield* owner(ctx, sessionID);
    const dirs = new Set(paths.map((value) => resource(path.resolve(base, value))));
    for (const dir of dirs) {
      if (!dir) continue;
      const id = key(root, dir);
      if (running) {
        const active = `${id}/${hash(callKey(running))}`;
        if (at) yield* ctx.storage.set(active, { dir, at, session: sessionID, ...running });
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
  "cat less head tail wc grep rg ls pwd stat du diff cmp file readlink realpath cd pushd popd echo printf".split(" "),
);

function visit(name: string, args: string[]) {
  if (!name) return true;
  const cmd = path.basename(name);
  if (cmd === "git") return readsGit(args);
  return reads.has(cmd);
}

function mentioned(command: string, workdir: string) {
  const paths = workdir.startsWith("/tmp/opencode/") && !workdir.includes("/.worktrees/") ? [workdir] : [];
  if (!command.includes(".worktrees/") && !workdir.includes(".worktrees/")) return paths;
  const runs = launches(command, workdir);
  if (runs.some(({ command: [name] }) => name === "cd")) runs.push(...literalLaunches(command, workdir, true));
  for (const {
    command: [name, ...args],
    dir,
    dirs,
  } of runs) {
    if (visit(name, args)) continue;
    if (name === redirection && dirs) paths.push(...dirs);
    else if (dir) paths.push(dir);
    for (const word of args) {
      if (!word.includes(".worktrees/")) continue;
      paths.push(literalPath(word, dir) ?? word);
    }
  }
  return paths;
}

function writes(input: Record<string, unknown>, directory: string) {
  if (typeof input.CommandLine === "string") return mentioned(input.CommandLine, directory);
  if (typeof input.Path === "string" && ("Content" in input || "Replacement" in input || "Edits" in input))
    return [input.Path];
  if (Schema.is(Shell)(input)) return mentioned(input.command, input.workdir ?? directory);
  if (typeof input.patchText === "string")
    return [...targets({ name: "patch", input: JSON.stringify(input), directory })];
  if (typeof input.path === "string" && ("content" in input || "oldString" in input)) return [input.path];
  return [];
}

export const track = Effect.fn("done.track")(function* (ctx: Plugin.Context) {
  const pending = new Map<string, { paths: string[]; at: number; native: boolean }>();
  yield* ctx.event.subscribe({ types: ["session.tool.called", "session.tool.success", "session.tool.failed"] }).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        const { sessionID, assistantMessageID, id } = event.data;
        const running = { messageID: assistantMessageID, callID: id };
        const token = callKey(running);
        if (event.type === "session.tool.called") {
          const { input } = event.data;
          const paths = writes(input, event.location?.directory ?? ctx.location.directory);
          if (!paths.some((entry) => entry.includes(".worktrees/"))) return;
          pending.set(token, { paths, at: event.created, native: "CommandLine" in input || "Path" in input });
          yield* record(ctx, sessionID, paths, { at: event.created, running });
        } else {
          const call = pending.get(token);
          if (!call) return;
          pending.delete(token);
          if (call.native && event.type === "session.tool.success")
            yield* record(ctx, sessionID, call.paths, { at: call.at });
          yield* record(ctx, sessionID, call.paths, { at: 0, running });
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
      return record(ctx, sessionID, mentioned(input.command, input.workdir ?? ctx.location.directory));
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
    return `This session used these worktrees or scratch folders, and they still exist: ${text([...left])}${left.size > 5 ? " and more" : ""}. Report what remains.`;
});
