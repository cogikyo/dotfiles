import type { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { members } from "./state.ts";

const Shell = Schema.Struct({ workdir: Schema.String });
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
  while (session.parentID) session = yield* ctx.session.get({ sessionID: session.parentID });
  return session;
});

function record(ctx: Plugin.Context, sessionID: Session.ID, paths: string[]) {
  if (!paths.some((value) => value.includes(".worktrees/") || value.includes("/tmp/opencode/"))) return Effect.void;
  return Effect.gen(function* () {
    const root = yield* owner(ctx, sessionID);
    const dirs = new Set(paths.map((value) => resource(path.resolve(root.location.directory, value))));
    for (const dir of dirs) {
      if (!dir || !present(dir)) continue;
      const id = key(root.id, dir);
      if ((yield* ctx.storage.get(id)) !== dir) yield* ctx.storage.set(id, dir);
    }
  }).pipe(Effect.ignoreCause({ log: "Warn", message: "done: could not record touched paths" }));
}

export const track = Effect.fn("done.track")(function* (ctx: Plugin.Context) {
  yield* ctx.tool.hook("execute.before", ({ tool, input, sessionID }) =>
    tool === "shell" && Schema.is(Shell)(input) ? record(ctx, sessionID, [input.workdir]) : Effect.void,
  );
  yield* ctx.tool.hook("execute.after", (event) =>
    event.status === "completed"
      ? record(ctx, event.sessionID, changed(event.tool, event.result.metadata?.files))
      : Effect.void,
  );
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
