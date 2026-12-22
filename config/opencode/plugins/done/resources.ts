import type { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Cause, Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { members, occupied } from "./state.ts";
import { advance, Checkout, committed, creation, generation, observe, remove } from "./worktree.ts";

const tracked = Schema.is(Checkout);
const Shell = Schema.Struct({ command: Schema.String, workdir: Schema.optionalKey(Schema.String) });
const Success = Schema.Struct({ status: Schema.Literal("completed"), exit: Schema.Literal(0) });
const Files = Schema.Array(Schema.Struct({ file: Schema.String }));
const text = (paths: string[]) => JSON.stringify(paths.slice(0, 5)).slice(0, 600);
const hash = (dir: string) => createHash("sha256").update(dir).digest("hex");
const key = (root: string, dir: string) => `task/${root}/${hash(dir)}`;
const use = (root: string, dir: string) => `use/${hash(dir)}/${root}`;
const resource = (value: string) =>
  path.normalize(value).match(/^(?:\/.*?\/\.worktrees\/[^/]+|\/tmp\/opencode\/[^/]+)/u)?.[0];

function changed(tool: string, files: unknown) {
  if (!["edit", "write", "patch"].includes(tool) || !Schema.is(Files)(files)) return [];
  return files.map(({ file }) => file);
}

function message(output: Tool.Result["content"]) {
  if (typeof output === "string") return output;
  return output?.[0]?.type === "text" ? output[0].text : "";
}

function present(dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
}

const forget = Effect.fn("done.forget")(function* (ctx: Plugin.Context, root: string, expected: Checkout | string) {
  const dir = typeof expected === "string" ? expected : expected.dir;
  if (!isDeepStrictEqual(expected, yield* ctx.storage.get(key(root, dir)))) return;
  yield* ctx.storage.remove(key(root, dir));
  yield* ctx.storage.remove(use(root, dir));
});

const owner = Effect.fn("done.owner")(function* (ctx: Plugin.Context, sessionID: Session.ID) {
  let session = yield* ctx.session.get({ sessionID });
  while (session.parentID) session = yield* ctx.session.get({ sessionID: session.parentID });
  return session;
});

const record = Effect.fn("done.record")(function* (
  ctx: Plugin.Context,
  root: string,
  dir: string,
  event?: {
    shell: typeof Shell.Type;
    output: string;
    main: string;
  },
) {
  const id = key(root, dir);
  const prior = yield* ctx.storage.get(id);
  if (prior === undefined) yield* ctx.storage.set(id, dir);
  if (dir.includes("/.worktrees/")) {
    const marker = use(root, dir);
    const stamp = generation(dir);
    if ((yield* ctx.storage.get(marker)) !== stamp) yield* ctx.storage.set(marker, stamp);
  }
  if (!event) return;
  const { shell, main, output } = event;
  const created = creation(shell.command, shell.workdir ?? main);
  if (created && created.dir === dir) {
    const value = yield* Effect.tryPromise((signal) => observe(created, signal));
    yield* ctx.storage.set(id, value);
  } else if (shell.workdir === dir && tracked(prior)) {
    const match = committed(shell.command, output);
    if (!match || match.branch !== prior.branch) return;
    const value = yield* Effect.tryPromise((signal) => advance(prior, match.prefix, signal));
    yield* ctx.storage.set(id, value);
  }
});

export const track = Effect.fn("done.track")(function* (ctx: Plugin.Context) {
  let last: string | undefined;
  yield* ctx.tool.hook("execute.before", (event) => {
    if (event.tool !== "shell" || !Schema.is(Shell)(event.input) || !event.input.workdir) return Effect.void;
    const { workdir } = event.input;
    if (!workdir.includes(".worktrees/") && !workdir.includes("/tmp/opencode/")) return Effect.void;
    return Effect.gen(function* () {
      const absolute = resource(workdir);
      if (absolute && !present(absolute)) return;
      const signature =
        absolute && `${event.sessionID}:${absolute.includes("/.worktrees/") ? generation(absolute) : absolute}`;
      if (signature && last === signature) return;
      const root = yield* owner(ctx, event.sessionID);
      const dir = absolute ?? resource(path.resolve(root.location.directory, workdir));
      if (dir) yield* record(ctx, root.id, dir);
      last = signature;
    }).pipe(Effect.ignoreCause({ log: "Warn", message: "done: could not mark checkout use" }));
  });
  yield* ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed") return Effect.void;
    const { tool, input, sessionID, result } = event;
    const shell = tool === "shell" && Schema.is(Shell)(input) ? input : undefined;
    const add = shell?.command.startsWith("git worktree add -b ");
    if (shell && !add && !shell.command.startsWith("git commit -F - ")) return Effect.void;
    const paths = shell?.workdir ? [shell.workdir] : changed(tool, result.metadata?.files);
    if (!add && !paths.some((value) => value.includes(".worktrees/") || value.includes("/tmp/opencode/")))
      return Effect.void;
    const completed = event.agent === "collab" && Schema.is(Success)(result.metadata);
    return Effect.gen(function* () {
      const root = yield* owner(ctx, sessionID);
      const main = root.location.directory;
      const proof =
        shell && completed && root.id === sessionID && !root.location.workspaceID
          ? { shell, main, output: message(result.content) }
          : undefined;
      const created = proof && creation(proof.shell.command, proof.shell.workdir ?? main);
      const dirs = new Set(paths.map((value) => resource(path.resolve(main, value))));
      if (created) dirs.add(created.dir);
      for (const dir of dirs) {
        if (dir) yield* record(ctx, root.id, dir, proof);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("done: ownership unverified", { sessionID, cause }),
      ),
    );
  });
});

function locations(tree: ReturnType<typeof members>) {
  const review = new Set<string>();
  for (const { directory, cwd } of tree) {
    for (const location of [directory, cwd]) {
      const dir = location && resource(location);
      if (dir && present(dir)) review.add(dir);
    }
  }
  return review;
}

export const resources = Effect.fn("done.resources")(function* (
  ctx: Plugin.Context,
  root: string,
  tree: ReturnType<typeof members>,
) {
  const prefix = `task/${root}/`;
  const candidates: Checkout[] = [];
  const review = locations(tree);
  let after: string | undefined;
  do {
    const page = yield* ctx.storage.scan({ prefix, limit: 32, after });
    for (const { key: id, value } of page.entries) {
      if (typeof value !== "string" && !tracked(value)) continue;
      const dir = typeof value === "string" ? value : value.dir;
      if (id !== key(root, dir)) continue;
      if (!present(dir)) {
        yield* forget(ctx, root, value);
        continue;
      }
      if (after || !eligible(value, review, candidates)) review.add(dir);
      else candidates.push(value);
    }
    after = page.next;
  } while (after);
  const notes: string[] = [];
  if (review.size)
    notes.push(
      `No automatic removal for unverified worktrees or scratch: ${text([...review])}${review.size > 5 ? " and more" : ""}. Report what remains.`,
    );
  if (candidates.length)
    notes.push(
      `Close will recheck and remove only clean, landed, exclusive worktrees and their local branches: ${text(candidates.map((tree) => tree.dir))}.`,
    );
  return { candidates, notes };
});

function eligible(value: unknown, review: Set<string>, candidates: Checkout[]): value is Checkout {
  return (
    tracked(value) &&
    value.tip !== value.base &&
    !review.has(value.dir) &&
    candidates.length < 5 &&
    value.dir.length <= 110
  );
}

const exclusive = Effect.fn("done.exclusive")(function* (
  ctx: Plugin.Context,
  file: string,
  root: string,
  { tree, stamp }: { tree: Checkout; stamp: string },
) {
  const users = yield* ctx.storage.scan({ prefix: `use/${hash(tree.dir)}/`, limit: 32 });
  const claims = users.entries.filter(
    ({ value }) => typeof value !== "string" || !/^\d+:\d+:\d+$/u.test(value) || value === stamp,
  );
  if (users.next || !claims.some(({ key: id, value }) => id === use(root, tree.dir) && value === stamp))
    return "shared or uncertain ownership";
  if (!isDeepStrictEqual(tree, yield* ctx.storage.get(key(root, tree.dir)))) return "ownership changed";
  if (claims.length > 1) return "shared checkout";
  if (occupied(file, tree.dir)) return "session in checkout";
});

export const cleanup = Effect.fn("done.cleanup")(function* (
  ctx: Plugin.Context,
  file: string,
  root: string,
  { candidates, current, report }: { candidates: Checkout[]; current: () => boolean; report: string[] },
) {
  for (const tree of candidates) {
    if (!present(tree.dir)) {
      yield* forget(ctx, root, tree);
      continue;
    }
    const guard = (stamp: string) =>
      Effect.gen(function* () {
        const issue = yield* exclusive(ctx, file, root, { tree, stamp });
        if (issue) throw new Error(issue);
        if (!current() || members(file, root).some((member) => member.active)) throw new Error("session active");
      });
    const reason = yield* Effect.tryPromise({
      try: async (signal) => {
        const proof = guard(generation(tree.dir));
        await remove(tree, () => Effect.runPromise(proof, { signal }), signal);
      },
      catch: (error) =>
        error instanceof Error && !("cmd" in error) ? error.message.slice(0, 120) : "Git or landed.sh refused",
    }).pipe(Effect.match({ onFailure: (why) => why, onSuccess: () => undefined }));
    if (reason) {
      report.push(`Check ${tree.dir} and local branch ${tree.branch}: ${reason}.`);
      continue;
    }
    report.push(`Removed ${tree.dir} and local branch ${tree.branch}.`);
    yield* forget(ctx, root, tree);
  }
});
