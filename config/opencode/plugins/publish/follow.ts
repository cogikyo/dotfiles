import { Effect } from "effect";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { home } from "../guard/paths.ts";
import { aim, type Due, type Prepared, type Result, send, tip } from "../guard/push.ts";
import { contains, type Range, uneven } from "../guard/release.ts";
import {
  type Attempt,
  attempt,
  CheckFailure,
  clean,
  type Failure,
  files,
  git,
  maxBuffer,
  reason,
  recover,
  replay,
  restarts,
  retryTests,
  short,
  turn,
} from "./replay.ts";

const common = path.join(home, "cogikyo/.git");
export const cogikyo = aim(common, "origin", "master");
const run = promisify(execFile);
const bash = path.join(import.meta.dir, "../limit/bash");

const text = async (signal: AbortSignal, push: Prepared, ...args: string[]) =>
  (await git(signal, push, args)).toString().replace(/\n$/u, "");

async function mergeBase(signal: AbortSignal, push: Prepared) {
  try {
    const master = await text(signal, push, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/master");
    return await text(signal, push, "merge-base", "--all", push.commit, master);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return;
    throw error;
  }
}

export async function scope(signal: AbortSignal, push: Prepared, saved?: string) {
  const base = saved ?? (await mergeBase(signal, push));
  if (!base || base === push.commit || !/^[a-f0-9]{40}$/u.test(base)) return;
  if (await uneven(signal, { base, tip: push.commit }, push.dir)) return;
  return base;
}

async function check(signal: AbortSignal, dir: string) {
  const cwd = path.join(dir, "cmds");
  if (!(await lstat(cwd)).isDirectory()) throw new Error("cmds/ is not a directory in the checkout.");
  const env = { ...clean, GOPROXY: "off", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  const go = (step: string) => {
    const args = ["-c", 'exec timeout --kill-after=5s 120s go "$1" -trimpath -buildvcs=false ./...', "bash", step];
    return run(bash, args, { cwd, env, signal, maxBuffer }).then(
      () => undefined,
      (error: Failure) => {
        if (signal.aborted) throw error;
        const { code, stdout, stderr } = error;
        if (code === 124 || code === 137) return "timed out after 120 seconds";
        const output = [stderr, stdout]
          .join("\n")
          .replace(/^(?:ok  |\?   )\t.*\n?/gmu, "")
          .trim();
        const test = /^--- FAIL: (\S+).*(?:\n[ \t]+(\S+\.go:\d+: .+))?/mu.exec(output);
        if (test) return `failed: ${test[1]}${test[2] ? ` (${test[2].slice(0, 90)})` : ""}`;
        return `failed: ${(output || reason(error)).slice(0, 200)}`;
      },
    );
  };
  const wrong = await go("build");
  if (wrong) throw new CheckFailure(`On today's master, go build ${wrong}`);
  return retryTests(() => go("test"));
}

export async function head(signal: AbortSignal, push: Prepared, base: string) {
  const onto = await tip(push);
  if (!onto) throw new Error(`${push.endpoint} has no ${push.ref}.`);
  if (onto === base) return onto;
  const flags = [
    "--no-write-fetch-head",
    "--no-tags",
    "--no-prune",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
    "--refmap=",
  ];
  await git(signal, push, ["fetch", ...flags, "--", push.endpoint, onto]);
  if (!(await contains(signal, onto, base, push.dir)))
    throw new Error(`master was rewritten and no longer has ${short(base)}.`);
  return onto;
}

async function read(signal: AbortSignal, push: Prepared, approved: Range, verify: boolean) {
  const onto = await head(signal, push, approved.base);
  if (onto === approved.base) return { onto, exact: !verify, code: verify };
  const base = await text(signal, push, "merge-base", "--all", approved.tip, onto);
  if (!verify && base === onto) return { onto, exact: true };
  if (base !== approved.base) throw new Error(`master no longer shares the approved base ${short(approved.base)}.`);
  const odd = await uneven(signal, approved, push.dir);
  if (odd) throw new Error(odd);
  if (verify) return { onto, exact: false, code: true };
  const paths = ["--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
  const log = ["--format=", "--no-notes", "--no-show-signature", "--diff-merges=separate"];
  const touched = await files(signal, push, "log", ...log, ...paths, `${base}..${onto}`);
  const code = touched.some((file) => !/^(?:docs|skills)\//u.test(file) && !/\.(?:md|markdown)$/iu.test(file));
  return { onto, exact: false, code };
}

export const due = (push: Prepared, commit: string, onto?: string): Due =>
  !push.base || commit === push.commit
    ? push
    : { ...push, commit, onto, replays: { base: push.base, tip: push.commit } };

const failed = (why: string): Result => ({ state: "failed", note: `Not pushed. ${why}` });
export const noted = (result: Result, remark?: string): Result =>
  remark ? { ...result, note: `${remark} ${result.note}` } : result;

export const follow = Effect.fn("publish.follow")(
  function* (
    push: Prepared & { base: string },
    save: (attempt?: Attempt) => Effect.Effect<void, unknown>,
    submitted?: Range,
  ) {
    const approved = submitted ?? { base: push.base, tip: push.commit };
    for (let tries = 0; tries <= restarts; tries++) {
      if (tries) yield* save();
      const { onto, exact, code } = yield* Effect.interruptible(
        attempt((signal) => read(signal, push, approved, !!submitted)),
      );
      const { next, remark } = exact
        ? { next: approved.tip, remark: undefined }
        : yield* Effect.interruptible(
            turn(replay(approved, onto, path.join(common, "objects"), code ? check : undefined)),
          );
      yield* save({ tip: next, onto, ...(remark && { remark }) });
      const result = yield* attempt(() => send(due(push, next, onto), onto));
      if (result) return noted(result, remark);
    }
    return failed(`master moved again each time, ${restarts + 1} tries in a row.`);
  },
  Effect.catch((error) => Effect.succeed(recover(error, failed))),
);
