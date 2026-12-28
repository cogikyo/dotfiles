import { Effect } from "effect";
import { execFile, type ExecFileException } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { candidate } from "../publish/offer.ts";
import { home } from "./paths.ts";
import type { Landing } from "./policy.ts";

export type Candidate = NonNullable<ReturnType<typeof candidate>>;
export type Range = Pick<Candidate, "base" | "tip">;
type State = { known: Map<string, Candidate> };

const RELEASE = Symbol.for("opencode.publish.turn");
const host = globalThis as typeof globalThis & { [RELEASE]?: State };
const state: State = (host[RELEASE] ??= { known: new Map() });
export const candidates = state.known;

export const root = path.join(home, "dotfiles");
const run = promisify(execFile);
export const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
};

export const exec = (signal: AbortSignal, ...args: string[]) =>
  run("git", args, { cwd: root, signal, timeout: 3000, env });

async function git(signal: AbortSignal, ...args: string[]) {
  const { stdout, stderr } = await exec(signal, ...args);
  if (stderr) throw new Error("Git reported a warning");
  return stdout;
}

export async function master(signal: AbortSignal) {
  const output = await git(
    signal,
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "HEAD",
    "--symbolic-full-name",
    "HEAD",
  );
  const [dir, admin, commit, ref] = output.split("\n");
  if (dir !== root || admin !== path.join(root, ".git") || ref !== "refs/heads/master")
    throw new Error("~/dotfiles is not on master.");
  return commit;
}

export async function contains(signal: AbortSignal, head: string, commit: string, dir = root) {
  try {
    await exec(signal, "-C", dir, "merge-base", "--is-ancestor", commit, head);
    return true;
  } catch (error) {
    if ((error as ExecFileException).code === 1) return false;
    throw error;
  }
}

export async function moved(signal: AbortSignal, { branch, tip }: Candidate) {
  const source = `refs/heads/${branch}`;
  return (await git(signal, "rev-parse", source, "--symbolic-full-name", source)) !== `${tip}\n${source}\n`;
}

export const stale = (local: Candidate) =>
  Effect.tryPromise(async (signal) => {
    if (await moved(signal, local)) return `The ${local.branch} tip moved.`;
    if (!(await contains(signal, await master(signal), local.base))) return "That base is not on the dotfiles master.";
  }).pipe(Effect.orElseSucceed(() => "Cannot verify the local dotfiles refs."));

export async function uneven(signal: AbortSignal, { base, tip }: Range, dir = root) {
  const flags = ["--reverse", "--topo-order", "--no-commit-header", "--format=%H %T %P"];
  const rows = (await git(signal, "-C", dir, "rev-list", ...flags, `${base}..${tip}`)).split("\n").filter(Boolean);
  let last = { id: base, tree: (await git(signal, "-C", dir, "rev-parse", `${base}^{tree}`)).trim() };
  for (const [id, tree, ...parents] of rows.map((row) => row.split(" "))) {
    if (parents.length !== 1 || parents[0] !== last.id) return "The approved commits include a merge.";
    if (tree === last.tree) return `${id.slice(0, 12)} is an empty commit.`;
    last = { id, tree };
  }
}

export function preflight(local: Candidate) {
  const { base, tip } = local;
  return Effect.tryPromise(async (signal) => {
    if ((await git(signal, "merge-base", base, tip)).trim() !== base)
      return "This is not a fast-forward from the stated base.";
    const odd = await uneven(signal, local);
    if (odd) return `${odd} Offer a straight line of commits that each change something.`;
    const paths = ["--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];
    const plugins = await git(signal, "diff", ...paths, base, tip, "--", "config/opencode/plugins/");
    if (plugins.split("\0").some((file) => /(?<!\.test)\.(?:tsx?|js|sh)$/u.test(file))) return;
    const log = ["--format=", "--no-notes", "--no-show-signature", "--ignore-submodules=none"];
    const changes = await git(signal, "log", ...log, ...paths, `${base}..${tip}`);
    if (!changes || changes.split("\0").some((file) => file && !/\.(?:md|markdown)$/iu.test(file)))
      return "Local landings need OpenCode plugin code or Markdown-only commits. Use the ordinary destination instead.";
  }).pipe(Effect.orElseSucceed(() => "Cannot verify this local dotfiles fast-forward."));
}

export const tracked = Effect.fn("guard.tracked")(function* (sessionID: string, merges: Landing[]) {
  const known = candidates.get(sessionID);
  if (!known) return false;
  if (merges.some(({ tip }) => tip.toLowerCase() === known.tip)) return true;
  for (const { dir, tip } of merges) {
    const revision =
      dir &&
      (yield* Effect.tryPromise((signal) =>
        git(signal, "-C", dir, "rev-parse", "--verify", "--end-of-options", `${tip}^{commit}`),
      ).pipe(Effect.orElseSucceed(() => undefined)));
    if (revision?.trim() === known.tip) return true;
    if (!revision && (tip === known.branch || tip === `refs/heads/${known.branch}`)) return true;
  }
  return false;
});

export const guard = Effect.fn("guard.landing")(function* (sessionID: string, merges: Landing[]) {
  if (merges.some(({ publish }) => publish) || (yield* tracked(sessionID, merges)))
    return "This landing is on a Publish card. Publish lands it once Cullyn approves; don't run it yourself.";
});
