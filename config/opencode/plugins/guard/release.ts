import { Effect, Semaphore } from "effect";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { candidate } from "../publish/offer.ts";
import { home } from "./paths.ts";
import type { Landing } from "./policy.ts";

type Candidate = NonNullable<ReturnType<typeof candidate>>;
type State = { turn: Semaphore.Semaphore; known: Map<string, Candidate> };

const RELEASE = Symbol.for("opencode.publish.turn");
const host = globalThis as typeof globalThis & { [RELEASE]?: State };
const state: State = (host[RELEASE] ??= { turn: Semaphore.makeUnsafe(1), known: new Map() });
export const turn = state.turn;
export const candidates = state.known;

const root = path.join(home, "dotfiles");
const run = promisify(execFile);
export const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
};

export const exec = (signal: AbortSignal, ...args: string[]) =>
  run("git", args, { cwd: root, signal, timeout: args[0] === "merge" ? 60_000 : 3000, env });

async function git(signal: AbortSignal, ...args: string[]) {
  const { stdout, stderr } = await exec(signal, ...args);
  if (stderr) throw new Error("Git reported a warning");
  return stdout;
}

export function inspect({ base, branch, tip }: Candidate) {
  return Effect.tryPromise(async (signal) => {
    const source = `refs/heads/${branch}`;
    const output = await git(
      signal,
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "HEAD",
      "--symbolic-full-name",
      "HEAD",
    );
    const [dir, admin, current, ref] = output.split("\n");
    if (dir !== root || admin !== path.join(root, ".git") || ref !== "refs/heads/master") return "unknown" as const;
    if (current === tip) return "tip" as const;
    if (current !== base) return "master" as const;
    const topic = await git(signal, "rev-parse", source, "--symbolic-full-name", source);
    return topic === `${tip}\n${source}\n` ? ("same" as const) : ("topic" as const);
  }).pipe(Effect.orElseSucceed(() => "unknown" as const));
}

export function stale(local: Candidate) {
  return inspect(local).pipe(
    Effect.map((refs) => {
      if (refs === "same") return;
      if (refs === "unknown") return "Cannot verify the local dotfiles refs.";
      if (refs === "topic") return `The ${local.branch} tip moved.`;
      return "The dotfiles master base moved.";
    }),
  );
}

export function preflight({ base, tip }: Candidate) {
  return Effect.tryPromise(async (signal) => {
    if ((await git(signal, "merge-base", base, tip)).trim() !== base)
      return "This is not a fast-forward from the stated base.";
    const files = await git(
      signal,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      tip,
      "--",
      "config/opencode/plugins/",
    );
    if (!files.split("\0").some((file) => /(?<!\.test)\.(?:tsx?|js|sh)$/u.test(file)))
      return "This revision does not change local OpenCode plugin code. Use the ordinary destination instead.";
  }).pipe(Effect.orElseSucceed(() => "Cannot verify this local plugin fast-forward."));
}

export const land = Effect.fn("guard.land")(function* (local: Candidate) {
  const reason = yield* stale(local);
  if (reason) return { state: "failed", note: `${reason} Nothing landed.` } as const;
  const merged = yield* Effect.tryPromise(() =>
    exec(AbortSignal.timeout(60_000), "merge", "--ff-only", local.tip),
  ).pipe(Effect.exit);
  const refs = yield* inspect(local);
  if (refs === "tip") return { state: "done", note: `master is at ${local.tip}` } as const;
  if (refs === "same" && merged._tag === "Failure")
    return { state: "failed", note: `Git refused the fast-forward: ${String(merged.cause)}`.slice(0, 300) } as const;
  return { state: "unknown", note: "Check master before another landing." } as const;
});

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
